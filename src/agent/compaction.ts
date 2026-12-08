import path from 'node:path';
import { estimateMessagesTokens, getModelContextLimit } from '../tokenizer.js';
import { createLogger } from '../utils/logger.js';
import { evictDuplicateToolOutputs, resolveToolCompressionConfig } from './toolCompression.js';

const log = createLogger('OMAgent:Compaction');

/**
 * Lossless micro-compaction: replace older `read_file` tool outputs in `history`
 * when a later turn re-reads the same file/range or mutates the same file.
 * Preserves prompt structure and avoids triggering lossy history summarization.
 */
export function evictStaleFileReads(
  history: any[],
  workspaceDir = process.cwd()
): { evictedCount: number; savedChars: number } {
  if (!Array.isArray(history) || history.length < 4) {
    return { evictedCount: 0, savedChars: 0 };
  }

  const normPath = (raw: unknown): string | null => {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    return path.resolve(workspaceDir, raw.trim()).toLowerCase();
  };

  // Map toolCallId -> { name, path, rangeKey }
  const callMeta = new Map<string, { name: string; filePath: string | null; rangeKey: string }>();
  for (const msg of history) {
    if (msg?.role === 'assistant' && Array.isArray(msg.toolCalls)) {
      for (const tc of msg.toolCalls) {
        if (!tc?.id) continue;
        const p = normPath(tc.args?.path || tc.args?.from || tc.args?.to);
        const startLine = tc.args?.startLine ?? '';
        const endLine = tc.args?.endLine ?? '';
        callMeta.set(tc.id, {
          name: tc.name,
          filePath: p,
          rangeKey: `${startLine}:${endLine}`
        });
      }
    }
  }

  const MUTATING_FILE_TOOLS = new Set(['write_file', 'patch_file', 'delete_file', 'move_file']);
  // Track the latest index where each file was mutated or read (full or specific range)
  const latestMutateIdx = new Map<string, number>();
  const latestFullReadIdx = new Map<string, number>();
  const latestRangeReadIdx = new Map<string, number>();

  for (let i = 0; i < history.length; i++) {
    const msg = history[i];
    if (msg?.role !== 'tool') continue;
    const meta = msg.toolCallId ? callMeta.get(msg.toolCallId) : undefined;
    const toolName = msg.name || meta?.name;
    let filePath = meta?.filePath || null;

    if (!filePath && typeof msg.content === 'string' && msg.content.startsWith('{')) {
      try {
        const parsed = JSON.parse(msg.content);
        if (parsed?.path) filePath = normPath(parsed.path);
      } catch {
        // ignore non-JSON
      }
    }
    if (!filePath) continue;

    const failed = typeof msg.content === 'string' && msg.content.includes('"success":false');
    if (failed) continue;

    if (MUTATING_FILE_TOOLS.has(toolName)) {
      latestMutateIdx.set(filePath, i);
    } else if (toolName === 'read_file') {
      const rKey = meta?.rangeKey || ':';
      if (rKey === ':') {
        latestFullReadIdx.set(filePath, i);
      }
      latestRangeReadIdx.set(`${filePath}|${rKey}`, i);
    }
  }

  let evictedCount = 0;
  let savedChars = 0;
  // Never evict the last 2 messages so immediate context stays intact
  const safeCutoff = history.length - 2;

  for (let i = 0; i < safeCutoff; i++) {
    const msg = history[i];
    if (msg?.role !== 'tool') continue;
    const meta = msg.toolCallId ? callMeta.get(msg.toolCallId) : undefined;
    const toolName = msg.name || meta?.name;
    if (toolName !== 'read_file') continue;

    const contentStr = typeof msg.content === 'string' ? msg.content : '';
    if (contentStr.length < 400 || contentStr.includes('"evicted":true')) continue;

    let filePath = meta?.filePath || null;
    let rawDisplayPath = '';
    if (contentStr.startsWith('{')) {
      try {
        const parsed = JSON.parse(contentStr);
        if (parsed?.path) {
          rawDisplayPath = String(parsed.path);
          if (!filePath) filePath = normPath(parsed.path);
        }
      } catch {
        // ignore
      }
    }
    if (!filePath) continue;

    const rKey = meta?.rangeKey || ':';
    const newerMutation = (latestMutateIdx.get(filePath) ?? -1) > i;
    const newerFullRead = (latestFullReadIdx.get(filePath) ?? -1) > i;
    const newerSameRange = (latestRangeReadIdx.get(`${filePath}|${rKey}`) ?? -1) > i;

    if (newerMutation || newerFullRead || newerSameRange) {
      const reason = newerMutation
        ? 'File was modified in a later step; re-read if needed.'
        : 'Superseded by a newer read_file of this file in a later step.';
      const stub = JSON.stringify({
        success: true,
        path: rawDisplayPath || filePath,
        evicted: true,
        reason
      });
      savedChars += Math.max(0, contentStr.length - stub.length);
      msg.content = stub;
      evictedCount++;
    }
  }

  if (evictedCount > 0) {
    log.debug(`Evicted ${evictedCount} stale file read(s), reclaiming ~${savedChars} chars`);
  }
  return { evictedCount, savedChars };
}

/**
 * Compute the split point for history compaction, preserving assistant/tool pairs.
 */
function findCompactionSplit(agent: any): { older: any[]; recent: any[]; totalTokens: number } | null {
  const maxMsgs = agent.config.maxHistoryMessages || 80;
  const configuredLimit =
    Number(agent.config.contextLength || 0) ||
    Number(agent.config.providers?.[agent.config.provider]?.contextLength || 0) ||
    Number(agent.config.routing?.contextLimitTokens || 0) ||
    undefined;
  const modelLimit = getModelContextLimit(agent.config.provider, agent.config.model, configuredLimit);
  // Scale compaction threshold with the active model's real context window instead of capping at 32K
  const defaultTokenThreshold = Math.min(Math.max(Math.floor(modelLimit * 0.72), 16000), 180000);
  const thresholdTokens = agent.config.compactionThresholdTokens
    || (agent.config.compactionThresholdChars ? Math.ceil(agent.config.compactionThresholdChars / 4) : defaultTokenThreshold);

  const { estimatedTokens: totalTokens } = estimateMessagesTokens(agent.history, '', agent.config.model);
  if (agent.history.length <= maxMsgs && totalTokens <= thresholdTokens) return null;

  const keepRecent = 12;
  if (agent.history.length <= keepRecent) return null;

  // Snap cutIndex so `recent` never starts on an orphaned `tool` message
  let cutIndex = agent.history.length - keepRecent;
  while (cutIndex > 0 && agent.history[cutIndex]?.role === 'tool') {
    cutIndex--;
  }
  if (cutIndex === 0) return null;

  return {
    older: agent.history.slice(0, cutIndex),
    recent: agent.history.slice(cutIndex),
    totalTokens
  };
}

/**
 * Token-aware history compaction for OMAgent.
 * Preserves assistant/tool message pairs and supports both `compactionThresholdTokens`
 * and legacy `compactionThresholdChars`.
 */
export function compactHistoryIfNeeded(agent: any) {
  evictStaleFileReads(agent.history, agent.config?.workspaceDir);
  if (resolveToolCompressionConfig(agent.config?.toolCompression).dedupCrossTurn) {
    evictDuplicateToolOutputs(agent.history);
  }
  const split = findCompactionSplit(agent);
  if (!split) return;
  const { older, recent, totalTokens } = split;

  const summaryLines: string[] = [];
  const touchedFiles = new Set<string>();
  const recentErrors: string[] = [];

  for (const msg of older) {
    if (msg.role === 'user') {
      summaryLines.push(`User: ${String(msg.content || '').slice(0, 300)}`);
    } else if (msg.role === 'assistant') {
      if (msg.content) {
        summaryLines.push(`Assistant: ${String(msg.content).slice(0, 300)}`);
      }
      if (Array.isArray(msg.toolCalls)) {
        for (const tc of msg.toolCalls) {
          const p = tc?.args?.path || tc?.args?.from || tc?.args?.to;
          if (typeof p === 'string' && p.trim()) touchedFiles.add(p.trim());
        }
      }
    } else if (msg.role === 'tool') {
      const contentStr = String(msg.content || '');
      summaryLines.push(`Tool(${msg.name}): ${contentStr.slice(0, 250)}`);
      if (contentStr.includes('"success":false') || contentStr.includes('Error:')) {
        recentErrors.push(`${msg.name}: ${contentStr.slice(0, 180)}`);
      }
    }
  }

  const sections: string[] = [
    `[Compacted Earlier Context (${older.length} turns)]`
  ];
  if (touchedFiles.size > 0) {
    sections.push(`Touched files: ${Array.from(touchedFiles).slice(-25).join(', ')}`);
  }
  if (recentErrors.length > 0) {
    sections.push(`Key errors encountered:\n${recentErrors.slice(-5).map((e) => `- ${e}`).join('\n')}`);
  }
  sections.push(summaryLines.slice(-40).join('\n'));

  const compactedMsg = {
    role: 'user',
    content: sections.join('\n')
  };

  agent.history = [compactedMsg, ...recent];
  agent.lastContextUsage = null;
  log.debug(`Compacted history from ${older.length + recent.length} to ${agent.history.length} messages (~${totalTokens} tokens)`);
}

/**
 * Async history compaction that optionally uses the agent's LLM to summarize
 * older turns (`agent.config.llmCompaction` or `options.useLLM`), falling back
 * cleanly to deterministic heuristic compaction on error or when disabled.
 * @param {any} agent
 * @param {{ useLLM?: boolean, model?: string }} [options]
 * @returns {Promise<{ compacted: boolean, mode?: 'llm' | 'heuristic' }>}
 */
export async function compactHistory(
  agent: any,
  options: { useLLM?: boolean; model?: string } = {}
): Promise<{ compacted: boolean; mode?: 'llm' | 'heuristic' }> {
  evictStaleFileReads(agent.history, agent.config?.workspaceDir);
  if (resolveToolCompressionConfig(agent.config?.toolCompression).dedupCrossTurn) {
    evictDuplicateToolOutputs(agent.history);
  }
  const split = findCompactionSplit(agent);
  if (!split) {
    return { compacted: false };
  }
  const { older, recent } = split;
  const useLLM = options.useLLM ?? Boolean(agent.config.llmCompaction);

  if (useLLM && (agent.router?.chat || agent.provider?.chat)) {
    try {
      const transcript = older.map((m: any) => {
        if (m.role === 'tool') return `Tool(${m.name}): ${String(m.content || '').slice(0, 400)}`;
        return `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${String(m.content || '').slice(0, 800)}`;
      }).join('\n');

      const chatParams = {
        model: options.model || agent.config.model,
        systemPrompt: 'Summarize this earlier conversation concisely. Preserve exact file paths, symbol names, key decisions, errors resolved, and pending tasks.',
        messages: [{ role: 'user', content: transcript.slice(0, 16000) }],
        temperature: 0.1
      };
      const res = agent.router?.chat
        ? await agent.router.chat(agent.provider, chatParams)
        : await agent.provider.chat(chatParams);

      const summary = String(res?.content || '').trim();
      if (summary) {
        agent.history = [{
          role: 'user',
          content: `[LLM-Compacted Earlier Context (${older.length} turns)]\n${summary}`
        }, ...recent];
        agent.lastContextUsage = null;
        log.debug(`LLM-compacted history from ${older.length + recent.length} to ${agent.history.length} messages`);
        return { compacted: true, mode: 'llm' };
      }
    } catch (err: any) {
      log.warn(`LLM compaction failed, falling back to heuristic compaction: ${err.message}`);
    }
  }

  compactHistoryIfNeeded(agent);
  return { compacted: true, mode: 'heuristic' };
}
