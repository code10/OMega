import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../utils/logger.js';
import { getOutputStyleDirective } from './compaction.js';
import { isLocalLiteProfileActive } from '../agent.js';

const log = createLogger('OMAgent:Prompt');
const STATIC_HOST_INFO = `Host: ${os.platform()} (${os.arch()}), CPUs: ${os.cpus().length}`;
const INSTRUCTION_FILE_CACHE = new Map<string, { mtimeMs: number; size: number; text: string }>();

/**
 * Auto-discover project-level instruction files from OMega and other popular coding agents
 * (AGENTS.md, CLAUDE.md, .cursorrules, .cursor/rules/*, .github/copilot-instructions.md, .omega/rules/*).
 * Loaded into the static system prompt prefix so it stays KV prompt-cache hot.
 */
export function discoverProjectInstructions(
  workspaceDir: string,
  maxChars = 6000
): { sources: string[]; content: string } {
  if (!workspaceDir || !fs.existsSync(workspaceDir)) {
    return { sources: [], content: '' };
  }

  const candidateFiles: Array<{ rel: string; abs: string }> = [];
  const singleFiles = [
    'AGENTS.md',
    'CLAUDE.md',
    '.github/copilot-instructions.md',
    '.cursorrules'
  ];
  for (const rel of singleFiles) {
    const abs = path.join(workspaceDir, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      candidateFiles.push({ rel, abs });
    }
  }

  const ruleDirs = ['.omega/rules', '.cursor/rules'];
  for (const dirRel of ruleDirs) {
    const dirAbs = path.join(workspaceDir, dirRel);
    if (fs.existsSync(dirAbs) && fs.statSync(dirAbs).isDirectory()) {
      try {
        const entries = fs.readdirSync(dirAbs).sort();
        for (const name of entries) {
          if (!/\.(md|mdc|txt)$/i.test(name)) continue;
          const abs = path.join(dirAbs, name);
          if (fs.statSync(abs).isFile()) {
            candidateFiles.push({ rel: `${dirRel}/${name}`, abs });
          }
        }
      } catch {
        // ignore unreadable rule directory
      }
    }
  }

  if (candidateFiles.length === 0) {
    return { sources: [], content: '' };
  }

  const sources: string[] = [];
  const chunks: string[] = [];
  let remaining = Math.max(500, maxChars);

  for (const { rel, abs } of candidateFiles) {
    if (remaining <= 80) break;
    try {
      const st = fs.statSync(abs);
      const cached = INSTRUCTION_FILE_CACHE.get(abs);
      let raw: string;
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        raw = cached.text;
      } else {
        raw = fs.readFileSync(abs, 'utf8').trim();
        INSTRUCTION_FILE_CACHE.set(abs, { mtimeMs: st.mtimeMs, size: st.size, text: raw });
        if (INSTRUCTION_FILE_CACHE.size > 64) {
          const oldest = INSTRUCTION_FILE_CACHE.keys().next().value;
          if (oldest) INSTRUCTION_FILE_CACHE.delete(oldest);
        }
      }
      if (!raw) continue;
      const slice = raw.length > remaining ? `${raw.slice(0, remaining)}\n...[truncated]` : raw;
      sources.push(rel);
      chunks.push(`### ${rel}\n${slice}`);
      remaining -= slice.length + rel.length + 12;
    } catch {
      // ignore unreadable file
    }
  }

  if (chunks.length === 0) {
    return { sources: [], content: '' };
  }
  return {
    sources,
    content: `\n\n<PROJECT_INSTRUCTIONS sources="${sources.join(', ')}">\n${chunks.join('\n\n')}\n</PROJECT_INSTRUCTIONS>`
  };
}

/**
 * Retrieve semantic memory recall context for a query.
 * @param {any} agent
 * @param {string} query
 * @param {number} [topK=4]
 * @returns {string}
 */
export function buildRecallContext(agent: any, query: string, topK = 4): string {
  if (!query || typeof query !== 'string') return '';
  const trimmed = query.trim();
  // Skip semantic recall for bare slash commands (e.g. "/state", "/debug") or tiny 1-word queries
  // so unrelated past sessions never hijack small local models.
  if (trimmed.length < 10 || /^\/\S+$/.test(trimmed)) return '';
  if (typeof agent.memory?.semanticSearch !== 'function') return '';
  try {
    const hits = agent.memory.semanticSearch(trimmed, { topK, minScore: 0.35 });
    if (!hits || hits.length === 0) return '';
    const lines = hits.map((h: any) => `- [${h.type || h.metadata?.type || 'memory'} | score ${h.score}] ${String(h.text).slice(0, 240)}`);
    return `\n<RELEVANT_MEMORY_RECALL>\n${lines.join('\n')}\n</RELEVANT_MEMORY_RECALL>\n`;
  } catch (err: any) {
    log.debug(`Semantic recall error: ${err.message}`);
    return '';
  }
}

/**
 * Build cache-friendly prompt parts: a stable static system prompt prefix
 * (eligible for provider prompt caching) and a separate dynamic memory/recall block.
 */
export function buildPromptParts(
  agent: any,
  options: Record<string, any> = {}
): { staticSystemPrompt: string; dynamicContext: string } {
  const memoryContext = agent.memory.getPromptContext({
    maxDailyLines: options.maxDailyLines || agent.config.maxDailyLogLines || 30
  });
  const recallContext = agent._buildRecallContext(options.query);
  const systemInfo = `${STATIC_HOST_INFO}, CWD: ${agent.config.workspaceDir || process.cwd()}, Project Root: ${agent.config.rootDir || process.cwd()}`;

  const isLiteLocal = isLocalLiteProfileActive(agent.config, agent.provider?.name || agent.config?.provider);
  const allSkills = agent.skills.list();
  const tools = [];
  const workflows = [];
  for (const s of allSkills) {
    if (s.type === 'workflow') workflows.push(s);
    else tools.push(s);
  }

  // Tool descriptions & JSON schemas are already sent natively in the `tools` parameter;
  // listing only compact tool names here avoids duplicating ~1.7K tokens on every turn.
  const activeToolNames = isLiteLocal && typeof agent.getFormattedTools === 'function'
    ? agent.getFormattedTools().map((t: any) => String(t?.name || t?.function?.name || '')).filter(Boolean)
    : tools.map((s) => s.name);
  const availableSkills = activeToolNames.length > 0
    ? isLiteLocal
      ? `Core Tools (${activeToolNames.length}/${tools.length}): ${activeToolNames.join(', ')}. Use 'search_tools' + 'load_tool' for additional tools on demand.`
      : `Tools (${activeToolNames.length}): ${activeToolNames.join(', ')} (full schemas in tool definitions)`
    : '- (No executable tool skills loaded)';

  const queryLower = String(options.query || '').toLowerCase();
  const matchedWorkflows = isLiteLocal
    ? workflows.filter((w) => Array.isArray(w.triggers) && w.triggers.some((t: string) => t && queryLower.includes(t.toLowerCase())))
    : workflows;
  const availableWorkflows = matchedWorkflows.length > 0
    ? `\nWorkflow & Playbook Directives (SKILL.md):\n` +
      matchedWorkflows.map((s) => `- ${s.name}: ${s.description}${s.triggers?.length ? ` [Triggers: ${s.triggers.join(', ')}]` : ''}`).join('\n')
    : '';

  const workspaceDir = agent.config.workspaceDir || process.cwd();
  const maxInstrChars = isLiteLocal
    ? Math.min(Number(agent.config.maxProjectInstructionChars || 1500), 1500)
    : Number(agent.config.maxProjectInstructionChars || 6000);
  const projectInstructions = agent.config.loadProjectInstructions === false
    ? { sources: [], content: '' }
    : discoverProjectInstructions(workspaceDir, maxInstrChars);

  const outputStyleNote = getOutputStyleDirective(agent.config.outputStyle);
  const outputStyleBlock = outputStyleNote ? `\n\n${outputStyleNote}` : '';

  const directives = isLiteLocal
    ? `Operating Directives:
1. Answer general questions directly without calling tools. Use tools only for files, commands, web, or system actions.
2. Be concise, grounded in observed output, and verify edits.
3. Runtime Identity: provider '${agent.config.provider}', model '${agent.config.model}'.`
    : `Operating Directives (Intelligence, Speed, Concision):
1. High-Precision Execution: Select the minimum set of tools needed, batch independent tool calls in a single turn when possible, and verify outcomes before concluding.
2. Concise Communication: Lead with the answer or result. Omit conversational filler, preambles, and repetition. Keep intermediate tool intent notes to one short sentence.
3. Adaptive Recovery: Never repeat an identical failing tool call; inspect the error, pivot strategy immediately, or report the root cause.
4. Persistent Knowledge: Use 'save_memory' to store high-value user preferences, architecture decisions, and key facts.
5. Runtime Identity: Active provider '${agent.config.provider}', model '${agent.config.model}'. Never claim to switch providers/models via 'save_memory' (handled exclusively by '/provider', '/model', '/cloud', '/local').`;

  const staticSystemPrompt = `${agent.config.systemPrompt}

Current System Environment:
${systemInfo}

Registered Capabilities & Tools:
${availableSkills}${availableWorkflows}

${directives}${outputStyleBlock}${projectInstructions.content}`;

  const dynamicContext = `${memoryContext}${recallContext}`.trim();
  return { staticSystemPrompt, dynamicContext };
}

/**
 * Build the complete dynamic system prompt with memory, semantic recall, and environment context.
 * @param {any} agent
 * @param {Record<string, any>} [options]
 * @returns {string}
 */
export function buildSystemPrompt(agent: any, options: Record<string, any> = {}): string {
  const { staticSystemPrompt, dynamicContext } = buildPromptParts(agent, options);
  return dynamicContext ? `${staticSystemPrompt}\n\n${dynamicContext}` : staticSystemPrompt;
}
