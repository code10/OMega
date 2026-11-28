import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { SessionReplay } from '../../replay.js';
import { readJsonBody, sendJson } from '../httpUtils.js';

export interface SessionRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  pathname: string;
  agent: any;
  agentManager?: any;
  sessionManager?: any;
}

function enrichPersistentSession(sessionData: any, sessionId: string, agentManager?: any): any {
  if (!sessionData || !agentManager) return sessionData;
  let configuredModel: string | null = null;
  let agentTitle: string | null = null;
  if (agentManager.persistentAgents) {
    for (const ag of agentManager.persistentAgents.values()) {
      if (ag.sessionId === sessionId) {
        if (ag.model) configuredModel = ag.model;
        if (ag.name) agentTitle = ag.name;
        break;
      }
    }
  }
  if (!agentTitle && Array.isArray(agentManager.runs)) {
    const matchedRun = agentManager.runs.find((r: any) => !r.agentId && r.sessionId === sessionId);
    if (matchedRun?.name) agentTitle = matchedRun.name;
  }

  if (!configuredModel && !agentTitle) return sessionData;

  const answers = configuredModel && Array.isArray(sessionData.answers)
    ? sessionData.answers.map((a: any) =>
        a && !a.requestedModel && !a.fallbackEvents?.[0]?.fromModel
          ? { ...a, requestedModel: configuredModel }
          : a
      )
    : sessionData.answers;

  return {
    ...sessionData,
    ...(agentTitle && !sessionData.title ? { title: agentTitle } : {}),
    ...(configuredModel ? { requestedModel: sessionData.requestedModel || configuredModel } : {}),
    answers
  };
}

export async function handleSessionRoutes(ctx: SessionRouteContext): Promise<boolean> {
  const { req, res, pathname, agent, agentManager, sessionManager } = ctx;

  // POST /api/sessions/:id/fork
  const forkMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/fork$/);
  if (forkMatch && req.method === 'POST') {
    const data: Record<string, any> | null = await readJsonBody(req, res);
    if (!data) return true;
    try {
      const sourceId = decodeURIComponent(forkMatch[1]);
      const forked = SessionReplay.forkFromStep(agent.memory, sourceId, data.step || 1, {
        overrideToolResult: data.overrideToolResult
      });
      sendJson(res, 200, { success: true, forkedSession: forked }, true);
    } catch (err: any) {
      sendJson(res, 400, { success: false, error: err.message });
    }
    return true;
  }

  // GET /api/sessions/:id/tape (Export portable SessionTape JSON)
  const tapeMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/tape$/);
  if (tapeMatch && req.method === 'GET') {
    try {
      const sourceId = decodeURIComponent(tapeMatch[1]);
      const tape = SessionReplay.exportTape(agent.memory, sourceId);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${sourceId}.tape.json"`);
      res.writeHead(200);
      res.end(JSON.stringify(tape, null, 2));
    } catch (err: any) {
      sendJson(res, 400, { success: false, error: err.message });
    }
    return true;
  }

  // POST /api/sessions/:id/save-eval (Pin session as deterministic regression test case)
  const saveEvalMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/save-eval$/);
  if (saveEvalMatch && req.method === 'POST') {
    try {
      const sourceId = decodeURIComponent(saveEvalMatch[1]);
      const tape = SessionReplay.exportTape(agent.memory, sourceId);
      const evalDir = path.join(path.resolve(agent.config.memoryDir || './memory'), 'evals');
      fs.mkdirSync(evalDir, { recursive: true });
      const tapePath = SessionReplay.saveTape(tape, path.join(evalDir, `${sourceId}.tape.json`));
      const suitePath = path.join(evalDir, 'regression-suite.json');
      const suite = fs.existsSync(suitePath)
        ? JSON.parse(fs.readFileSync(suitePath, 'utf8'))
        : { name: 'OMega Regression Suite', cases: [] };
      const caseId = `regression_${sourceId}`;
      const existingIdx = suite.cases.findIndex((c: any) => c.id === caseId);
      const entry = { id: caseId, tapePath, maxStepsExpected: Math.max(1, (tape.turns?.length || 1) + 2) };
      if (existingIdx >= 0) suite.cases[existingIdx] = entry;
      else suite.cases.push(entry);
      fs.writeFileSync(suitePath, JSON.stringify(suite, null, 2) + '\n', 'utf8');
      sendJson(res, 200, { success: true, caseId, tapePath, suitePath, totalCases: suite.cases.length });
    } catch (err: any) {
      sendJson(res, 400, { success: false, error: err.message });
    }
    return true;
  }

  // POST /api/sessions/:id/replay
  const replayMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/replay$/);
  if (replayMatch && req.method === 'POST') {
    const data: Record<string, any> | null = await readJsonBody(req, res);
    if (!data) return true;
    try {
      const sourceId = decodeURIComponent(replayMatch[1]);
      const replayRes = await SessionReplay.deterministicReplay(agent, sourceId, {
        mockTools: data.mockTools !== false
      });
      sendJson(res, 200, { success: true, ...replayRes }, true);
    } catch (err: any) {
      sendJson(res, 400, { success: false, error: err.message });
    }
    return true;
  }

  // POST /api/compare
  if (pathname === '/api/compare' && req.method === 'POST') {
    const data: Record<string, any> | null = await readJsonBody(req, res);
    if (!data) return true;
    if (!data.prompt || !Array.isArray(data.targets) || data.targets.length === 0) {
      sendJson(res, 400, { success: false, error: 'prompt and targets[] are required' });
      return true;
    }
    try {
      const comparison = await SessionReplay.compareModels(agent.options, data.prompt, data.targets);
      sendJson(res, 200, { success: true, ...comparison }, true);
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // POST /api/reset
  if (pathname === '/api/reset' && req.method === 'POST') {
    if (sessionManager?.createNewSession) {
      const { sessionId: newId, agent: newAgent } = sessionManager.createNewSession();
      sendJson(res, 200, {
        success: true,
        sessionId: newId,
        contextUsage: typeof newAgent.getContextUsage === 'function' ? newAgent.getContextUsage() : undefined
      });
      return true;
    }
    agent.reset();
    sendJson(res, 200, {
      success: true,
      sessionId: agent.sessionId,
      contextUsage: typeof agent.getContextUsage === 'function' ? agent.getContextUsage() : undefined
    });
    return true;
  }

  // POST /api/clear or POST /api/sessions/clear
  if ((pathname === '/api/clear' || pathname === '/api/sessions/clear') && req.method === 'POST') {
    const activeAgent = sessionManager?.getAgent ? sessionManager.getAgent() : agent;
    const cleared = activeAgent.clearCurrentSession();
    sendJson(res, 200, {
      ...cleared,
      contextUsage: typeof activeAgent.getContextUsage === 'function' ? activeAgent.getContextUsage() : undefined
    });
    return true;
  }

  // GET /api/sessions
  if (pathname === '/api/sessions' && req.method === 'GET') {
    try {
      /** @type {Array<Record<string, any>>} */
      const sessions = agent.memory.listSessions();
      const currentSessionId = sessionManager?.activeSessionId || agent.sessionId;
      const seenIds = new Set(sessions.map((s: any) => s.sessionId));

      // Include all in-memory / running sessions from SessionManager so new or active sessions never disappear
      const inMemoryAgents: Array<[string, any]> = sessionManager?.sessions
        ? Array.from(sessionManager.sessions.entries())
        : (agent.sessionId ? [[agent.sessionId, agent]] : []);

      for (const [sid, sAgent] of inMemoryAgents) {
        if (!sid || seenIds.has(sid)) continue;
        const isEmpty = (sAgent.history?.length || 0) === 0 && (sAgent.answers?.length || 0) === 0;
        const isRunning = Boolean(sessionManager?.locks?.has(sid));
        if (isEmpty && sid !== currentSessionId && !isRunning) continue;
        seenIds.add(sid);
        const match = sid.match(/^session_(\d+)$/);
        const num = match ? parseInt(match[1], 10) : Infinity;
        sessions.push({
          file: `${sid}.json`,
          sessionId: sid,
          sessionNumber: num,
          timestamp: new Date().toISOString(),
          provider: sAgent.config.provider,
          model: sAgent.config.model,
          target: sAgent._getTarget?.() || 'local',
          historyLength: sAgent.history?.length || 0,
          answersCount: sAgent.answers?.length || 0,
          firstTask: sAgent.history?.[0]?.content || '(New conversation)',
          latestAnswer: sAgent.answers?.slice(-1)[0]?.answer || '',
          isCurrent: sid === currentSessionId,
          isNew: (sAgent.history?.length || 0) === 0
        });
      }
      sessions.sort((a: any, b: any) => a.sessionNumber - b.sessionNumber);
      if (agentManager) {
        const sessionNameMap = new Map<string, string>();
        if (agentManager.persistentAgents) {
          for (const ag of agentManager.persistentAgents.values()) {
            if (ag.sessionId && ag.name) sessionNameMap.set(ag.sessionId, ag.name);
          }
        }
        if (Array.isArray(agentManager.runs)) {
          for (const r of agentManager.runs) {
            if (!r.agentId && r.sessionId && r.name && !sessionNameMap.has(r.sessionId)) {
              sessionNameMap.set(r.sessionId, r.name);
            }
          }
        }
        for (const s of sessions) {
          if (!s.title && sessionNameMap.has(s.sessionId)) {
            s.title = sessionNameMap.get(s.sessionId);
          }
        }
      }
      sendJson(res, 200, { success: true, currentSessionId, sessions });
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // POST /api/sessions/switch
  if (pathname === '/api/sessions/switch' && req.method === 'POST') {
    const data: Record<string, any> | null = await readJsonBody(req, res);
    if (!data) return true;
    const { sessionId } = data;
    if (!sessionId || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
      sendJson(res, 400, { error: 'Valid sessionId is required' });
      return true;
    }
    try {
      if (sessionManager?.switchToSession) {
        const { sessionId: switchedId, agent: switchedAgent, sessionData: rawData } = sessionManager.switchToSession(sessionId);
        const sessionData = enrichPersistentSession(rawData, switchedId, agentManager);
        sendJson(res, 200, {
          success: true,
          sessionId: switchedId,
          provider: switchedAgent.config.provider,
          model: switchedAgent.config.model,
          target: switchedAgent._getTarget?.() || 'local',
          session: sessionData,
          contextUsage: typeof switchedAgent.getContextUsage === 'function' ? switchedAgent.getContextUsage() : undefined
        });
        return true;
      }
      const sessionData = enrichPersistentSession(agent.resumeSession(sessionId), sessionId, agentManager);
      sendJson(res, 200, {
        success: true,
        sessionId: agent.sessionId,
        session: sessionData,
        contextUsage: typeof agent.getContextUsage === 'function' ? agent.getContextUsage() : undefined
      });
    } catch (err: any) {
      sendJson(res, 400, { error: err.message });
    }
    return true;
  }

  // POST /api/sessions/reset-counter or /api/sessions/clear-all
  if ((pathname === '/api/sessions/reset-counter' || pathname === '/api/sessions/clear-all') && req.method === 'POST') {
    try {
      const resetRes = sessionManager?.resetAllSessions
        ? sessionManager.resetAllSessions()
        : agent.resetSessionCounter();
      sendJson(res, 200, {
        ...resetRes,
        contextUsage: typeof agent.getContextUsage === 'function' ? agent.getContextUsage() : undefined
      });
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // GET /api/sessions/:sessionId/export
  if (pathname.startsWith('/api/sessions/') && pathname.endsWith('/export') && req.method === 'GET') {
    try {
      const segments = pathname.replace('/api/sessions/', '').split('/');
      const sessionId = path.basename(segments[0]);
      if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
        sendJson(res, 400, { error: 'Invalid session ID' });
        return true;
      }

      const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const format = (urlObj.searchParams.get('format') || 'markdown').toLowerCase();

      const sessionData = sessionId === agent.sessionId
        ? {
            sessionId: agent.sessionId,
            history: agent.history,
            answers: agent.answers || [],
            provider: agent.config.provider,
            model: agent.config.model,
            target: agent._getTarget(),
            timestamp: new Date().toISOString()
          }
        : agent.memory.loadSession(sessionId);

      if (!sessionData) {
        sendJson(res, 404, { error: `Session '${sessionId}' not found` });
        return true;
      }

      if (format === 'json') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${sessionId}_transcript.json"`);
        res.writeHead(200);
        res.end(JSON.stringify(sessionData, null, 2));
        return true;
      }

      const history = sessionData.history || [];
      let md = `# OMega Session Transcript: ${sessionId}\n\n`;
      md += `**Date:** ${sessionData.timestamp || new Date().toISOString()}\n`;
      md += `**Provider:** ${sessionData.provider || agent.config.provider} [${sessionData.model || agent.config.model}]\n`;
      if (sessionData.target) md += `**Target:** ${sessionData.target}\n`;
      if (Array.isArray(sessionData.answers)) md += `**Model Answers Logged:** ${sessionData.answers.length}\n`;
      md += `**Total Messages:** ${history.length}\n\n---\n\n`;

      for (const msg of history) {
        let roleTitle = msg.role === 'user' ? 'User' : (msg.role === 'assistant' ? 'Agent' : msg.role);
        if (msg.role === 'assistant' && (msg.model || msg.provider)) {
          roleTitle += ` (${msg.provider || sessionData.provider || ''}: ${msg.model || sessionData.model || ''})`;
        }
        md += `### ${roleTitle}\n\n${msg.content || ''}\n\n`;
      }

      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${sessionId}_transcript.md"`);
      res.writeHead(200);
      res.end(md);
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  return false;
}
