import type http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonBody } from '../httpUtils.js';

export interface SkillRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  pathname: string;
  agent: any;
  allowSkillCreation: boolean;
}

export async function handleSkillRoutes(ctx: SkillRouteContext): Promise<boolean> {
  const { req, res, pathname, agent, allowSkillCreation } = ctx;

  // GET /api/skills
  if (pathname === '/api/skills' && req.method === 'GET') {
    const skillsDir = agent.config.skillsDir;
    const resolveAddedAt = (s: any): number => {
      if (typeof s.addedAt === 'number' && Number.isFinite(s.addedAt)) return s.addedAt;
      if (skillsDir && s.source !== 'builtin' && s.source !== 'mcp') {
        const candidates = [
          s.filePath,
          s.dir ? path.join(s.dir, 'SKILL.md') : null,
          path.join(skillsDir, s.name, 'SKILL.md'),
          path.join(skillsDir, `${s.name}.js`),
          path.join(skillsDir, `${s.name}.mjs`),
          path.join(skillsDir, `${s.name}.cjs`)
        ].filter((p): p is string => typeof p === 'string' && p.length > 0);
        for (const p of candidates) {
          try {
            if (fs.existsSync(p)) {
              const st = fs.statSync(p);
              return st.mtimeMs || st.birthtimeMs || 0;
            }
          } catch {
            // ignore stat error
          }
        }
      }
      return 0;
    };
    const skills = agent.skills.list().map((s: any, idx: number) => ({
      name: s.name,
      description: s.description,
      parameters: s.parameters,
      type: s.type || 'function',
      source: s.source || 'builtin',
      references: s.references || [],
      triggers: s.triggers || [],
      addedAt: resolveAddedAt(s),
      orderIndex: idx
    }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ skills }, null, 2));
    return true;
  }

  // GET /api/skills/:skillName/references/:refName (Read workflow runbook reference)
  if (pathname.startsWith('/api/skills/') && pathname.includes('/references/') && req.method === 'GET') {
    try {
      const parts = pathname.replace('/api/skills/', '').split('/references/');
      const skillName = path.basename(parts[0]);
      const refName = path.basename(parts[1]);

      if (!/^[a-zA-Z0-9_.-]+$/.test(skillName) || !/^[a-zA-Z0-9_.-]+$/.test(refName)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Invalid skill or reference filename' }));
        return true;
      }

      const refPath = path.resolve(agent.config.skillsDir, skillName, 'references', refName);
      const rel = path.relative(agent.config.skillsDir, refPath);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Access Denied' }));
        return true;
      }

      if (fs.existsSync(refPath) && fs.statSync(refPath).isFile()) {
        const content = fs.readFileSync(refPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          skill: skillName,
          reference: refName,
          content
        }));
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: `Reference '${refName}' not found for skill '${skillName}'` }));
      }
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return true;
  }

  // POST /api/skills/create (Interactively scaffold and register new skill - disabled by default)
  if (pathname === '/api/skills/create' && req.method === 'POST') {
    if (!allowSkillCreation) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: false,
        error: 'Skill creation via API is disabled by default. Enable gateway.allowSkillCreation in om.config.json to allow it.'
      }));
      return true;
    }
    const data: Record<string, any> | null = await readJsonBody(req, res);
    if (!data) return true;
    try {
      const { type, name, description, prompt, triggers, code } = data;
      if (!name || !/^[a-zA-Z0-9_-]+$/.test(name.trim())) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Valid skill name (letters, numbers, hyphens) is required' }));
        return true;
      }

      const cleanName = name.trim().toLowerCase();
      const cleanDesc = (description || `Custom ${type || 'workflow'} skill ${cleanName}`).trim();
      const skillsDir = agent.config.skillsDir;
      if (!fs.existsSync(skillsDir)) {
        fs.mkdirSync(skillsDir, { recursive: true });
      }

      let createdPath = '';
      if (type === 'tool') {
        // JavaScript executable tool
        const toolFile = path.join(skillsDir, `${cleanName}.js`);
        const toolCode = code && code.trim() ? code.trim() : `export const skill = {
  name: '${cleanName}',
  description: ${JSON.stringify(cleanDesc)},
  parameters: {
    type: 'object',
    properties: {
      input: { type: 'string', description: 'Task input parameter' }
    }
  },
  async execute(args, context) {
    return {
      success: true,
      message: 'Executed ${cleanName} successfully',
      args
    };
  }
};
`;
        fs.writeFileSync(toolFile, toolCode, 'utf8');
        createdPath = toolFile;
      } else {
        // Workflow directive (SKILL.md)
        const skillFolder = path.join(skillsDir, cleanName);
        if (!fs.existsSync(skillFolder)) {
          fs.mkdirSync(skillFolder, { recursive: true });
        }
        const cleanTriggers = Array.isArray(triggers) && triggers.length > 0 ? triggers : ['user', 'model'];
        const skillMdFile = path.join(skillFolder, 'SKILL.md');
        const mdContent = `---
name: ${cleanName}
description: ${cleanDesc}
disable-model-invocation: true
triggers: [${cleanTriggers.join(', ')}]
---

${prompt && prompt.trim() ? prompt.trim() : `Execute procedure for ${cleanName}. Be concise, practical, and clear.`}
`;
        fs.writeFileSync(skillMdFile, mdContent, 'utf8');
        createdPath = skillMdFile;
      }

      // Reload skills registry immediately
      await agent.skills.loadFromDirectory(skillsDir);
      agent._emitConfigUpdate();

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        name: cleanName,
        type: type || 'workflow',
        path: createdPath,
        message: `Skill '${cleanName}' created and registered successfully`
      }));
    } catch (err: any) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return true;
  }

  return false;
}
