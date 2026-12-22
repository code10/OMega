import path from 'node:path';
import type { ChatMessage, OMConfig, ProviderLike } from '../types.js';
import { estimateMessagesTokens, getModelContextLimit } from '../tokenizer.js';
import { createLogger } from '../utils/logger.js';
import { evictDuplicateToolOutputs, resolveToolCompressionConfig } from './toolCompression.js';

const log = createLogger('OMAgent:Compaction');

export interface CompactionAgentLike {
  config?: Partial<OMConfig>;
  history: ChatMessage[];
  provider?: ProviderLike | null;
  router?: {
    chat?: (provider: ProviderLike | null | undefined, params: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  };
  memory?: {
    appendDailyJournal?: (entry: string) => void;
    saveSession?: (sessionId: string, messages: ChatMessage[], meta?: Record<string, unknown>) => void;
  };
  sessionId?: string;
  lastContextUsage?: Record<string, unknown> | null;
  emit?: (event: string, payload?: unknown) => boolean;
  _logActivity?: (type: string, data: Record<string, unknown>) => void;
}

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

  // Map toolCallId -> { name, path, secondaryPath, rangeKey }
  const callMeta = new Map<string, { name: string; filePath: string | null; secondaryPath: string | null; rangeKey: string }>();
  for (const msg of history) {
    if (msg?.role === 'assistant' && Array.isArray(msg.toolCalls)) {
      for (const tc of msg.toolCalls) {
        if (!tc?.id) continue;
        const p = normPath(tc.args?.path || tc.args?.from || tc.args?.to);
        const secondaryPath = tc.args?.from && tc.args?.to ? normPath(tc.args.to) : null;
        const startLine = tc.args?.startLine ?? '';
        const endLine = tc.args?.endLine ?? '';
        callMeta.set(tc.id, {
          name: tc.name,
          filePath: p,
          secondaryPath,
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
      if (meta?.secondaryPath) {
        latestMutateIdx.set(meta.secondaryPath, i);
      }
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

export interface AdaptiveContextBudget {
  modelLimit: number;
  reserveOutputTokens: number;
  usableBudget: number;
  tier1Threshold: number;
  tier2Threshold: number;
  tier3Threshold: number;
  policy: 'reserve-output' | 'percentage' | 'absolute';
}

export type OutputStylePreset = 'default' | 'terse' | 'less-code' | 'action-first';

const OUTPUT_STYLE_DIRECTIVES: Record<Exclude<OutputStylePreset, 'default'>, string> = {
  terse: 'Output Style (Terse): Omit filler, pleasantries, and hedging. Preserve all technical precision, file paths, and code verbatim.',
  'less-code': 'Output Style (Less Code): Prefer the smallest working diff, reuse existing helpers, and avoid unnecessary abstractions.',
  'action-first': 'Output Style (Action-First): Lead with the direct fix or command, use numbered steps, and end with one concrete next step.'
};

export function getOutputStyleDirective(style?: string): string | null {
  const key = String(style || '').trim().toLowerCase() as OutputStylePreset;
  if (!key || key === 'default') return null;
  return OUTPUT_STYLE_DIRECTIVES[key as Exclude<OutputStylePreset, 'default'>] || null;
}

/**
 * Compute an adaptive context budget (`reserve-output` by default) that sets aside
 * reply tokens + safety margin and defines a 3-tier progressive compression ladder:
 *   Tier 1 (50%): Lossless stale-read eviction + cross-turn tool dedup
 *   Tier 2 (70%): Older tool-output aging (keeps recent turns byte-exact)
 *   Tier 3 (85%): Full history summarization
 */
export function computeAdaptiveContextBudget(agent: CompactionAgentLike): AdaptiveContextBudget {
  const cfg = agent?.config || {};
  const configuredLimit =
    Number(cfg.contextLength || 0) ||
    Number((cfg.provider ? cfg.providers?.[cfg.provider]?.contextLength : 0) || 0) ||
    Number(cfg.routing?.contextLimitTokens || 0) ||
    undefined;
  const modelLimit = getModelContextLimit(cfg.provider, cfg.model, configuredLimit);
  const budgetCfg = cfg.contextBudget || {};
  const policy: 'reserve-output' | 'percentage' | 'absolute' =
    budgetCfg.policy === 'percentage' || budgetCfg.policy === 'absolute'
      ? budgetCfg.policy
      : 'reserve-output';

  const defaultReserve = Math.min(Math.max(Math.floor(modelLimit * 0.12), 2048), 16384);
  const reserveOutputTokens = Math.min(
    Math.floor(modelLimit * 0.4),
    Math.max(512, Number(budgetCfg.reserveOutputTokens ?? cfg.reserveOutputTokens ?? defaultReserve))
  );

  let usableBudget: number;
  if (policy === 'absolute' && Number(budgetCfg.targetTokens) > 0) {
    usableBudget = Math.min(modelLimit, Math.max(4096, Number(budgetCfg.targetTokens)));
  } else if (policy === 'percentage' && Number(budgetCfg.percentage) > 0 && Number(budgetCfg.percentage) <= 1) {
    usableBudget = Math.max(4096, Math.floor(modelLimit * Number(budgetCfg.percentage)));
  } else {
    usableBudget = Math.max(4096, modelLimit - reserveOutputTokens);
  }

  const tier1Threshold = Math.round(usableBudget * Number(budgetCfg.tier1Ratio ?? 0.50));
  const tier2Threshold = Math.round(usableBudget * Number(budgetCfg.tier2Ratio ?? 0.70));
  const defaultTier3 = Math.min(Math.max(Math.round(usableBudget * Number(budgetCfg.tier3Ratio ?? 0.85)), 16000), 180000);
  const explicitThreshold =
    Number(cfg.compactionThresholdTokens || 0) ||
    (cfg.compactionThresholdChars ? Math.ceil(Number(cfg.compactionThresholdChars) / 4) : 0);
  const tier3Threshold = explicitThreshold > 0 ? explicitThreshold : defaultTier3;

  return {
    modelLimit,
    reserveOutputTokens,
    usableBudget,
    tier1Threshold,
    tier2Threshold,
    tier3Threshold,
    policy
  };
}

/**
 * Tier 2 progressive compression: shrink verbose tool outputs in older turns
 * (outside the most recent `keepRecent` messages) while keeping the conversation
 * structure, user/assistant turns, and recent context completely intact.
 */
export function ageOlderToolOutputs(
  history: any[],
  options: { keepRecent?: number; maxAgedChars?: number } = {}
): { agedCount: number; savedChars: number } {
  const keepRecent = options.keepRecent ?? 12;
  const maxAgedChars = options.maxAgedChars ?? 500;
  if (!Array.isArray(history) || history.length <= keepRecent) {
    return { agedCount: 0, savedChars: 0 };
  }

  const cutoff = history.length - keepRecent;
  let agedCount = 0;
  let savedChars = 0;

  for (let i = 0; i < cutoff; i++) {
    const msg = history[i];
    if (msg?.role !== 'tool') continue;
    const contentStr = typeof msg.content === 'string' ? msg.content : '';
    if (contentStr.length <= maxAgedChars) continue;
    if (
      contentStr.includes('"evicted":true') ||
      contentStr.includes('"deduplicated":true') ||
      contentStr.includes('"aged":true')
    ) {
      continue;
    }

    const headLen = Math.max(120, Math.floor(maxAgedChars * 0.55));
    const tailLen = Math.max(80, Math.floor(maxAgedChars * 0.25));
    const agedPreview = `${contentStr.slice(0, headLen)}\n...[aged ${contentStr.length - headLen - tailLen} chars from earlier turn]...\n${contentStr.slice(contentStr.length - tailLen)}`;
    const stub = JSON.stringify({
      aged: true,
      tool: msg.name || 'tool',
      originalChars: contentStr.length,
      preview: agedPreview
    });

    if (stub.length < contentStr.length) {
      savedChars += contentStr.length - stub.length;
      msg.content = stub;
      agedCount++;
    }
  }

  if (agedCount > 0) {
    log.debug(`Tier-2 aged ${agedCount} older tool output(s), reclaiming ~${savedChars} chars`);
  }
  return { agedCount, savedChars };
}

/**
 * Compute the split point for history compaction, preserving assistant/tool pairs.
 * Runs Tier-2 progressive tool aging before triggering Tier-3 lossy summarization.
 */
function findCompactionSplit(agent: any): { older: any[]; recent: any[]; totalTokens: number } | null {
  const maxMsgs = agent.config.maxHistoryMessages || 80;
  const budget = computeAdaptiveContextBudget(agent);
  const keepRecent = 12;

  let { estimatedTokens: totalTokens } = estimateMessagesTokens(agent.history, '', agent.config.model);

  // Tier 2: Progressive tool-output aging at >= 70% usable budget (before hard Tier-3 summarization)
  if (totalTokens >= budget.tier2Threshold && agent.history.length > keepRecent) {
    const aged = ageOlderToolOutputs(agent.history, { keepRecent });
    if (aged.agedCount > 0) {
      totalTokens = estimateMessagesTokens(agent.history, '', agent.config.model).estimatedTokens;
    }
  }

  if (agent.history.length <= maxMsgs && totalTokens <= budget.tier3Threshold) return null;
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

function applyHeuristicCompaction(
  agent: CompactionAgentLike,
  older: any[],
  recent: any[],
  totalTokens: number
): void {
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
          for (const candidate of [tc?.args?.path, tc?.args?.from, tc?.args?.to]) {
            if (typeof candidate === 'string' && candidate.trim()) touchedFiles.add(candidate.trim());
          }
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

  const compactedMsg: ChatMessage = {
    role: 'user',
    content: sections.join('\n')
  };

  agent.history = [compactedMsg, ...recent];
  agent.lastContextUsage = null;
  log.debug(`Compacted history from ${older.length + recent.length} to ${agent.history.length} messages (~${totalTokens} tokens)`);
}

/**
 * Token-aware history compaction for OMAgent.
 * Preserves assistant/tool message pairs and supports both `compactionThresholdTokens`
 * and legacy `compactionThresholdChars`.
 */
export function compactHistoryIfNeeded(agent: CompactionAgentLike) {
  evictStaleFileReads(agent.history, agent.config?.workspaceDir);
  if (resolveToolCompressionConfig(agent.config?.toolCompression).dedupCrossTurn) {
    evictDuplicateToolOutputs(agent.history);
  }
  const split = findCompactionSplit(agent);
  if (!split) return;
  applyHeuristicCompaction(agent, split.older, split.recent, split.totalTokens);
}

/**
 * Async history compaction that optionally uses the agent's LLM to summarize
 * older turns (`agent.config.llmCompaction` or `options.useLLM`), falling back
 * cleanly to deterministic heuristic compaction on error or when disabled.
 * @param {any} agent
 * @param {{ useLLM?: boolean, model?: string }} [options]
 * @returns {Promise<{ compacted: boolean, mode?: 'llm' | 'heuristic', staleEvicted?: number }>}
 */
export async function compactHistory(
  agent: CompactionAgentLike,
  options: { useLLM?: boolean; model?: string } = {}
): Promise<{ compacted: boolean; mode?: 'llm' | 'heuristic'; staleEvicted?: number }> {
  const staleRes = evictStaleFileReads(agent.history, agent.config?.workspaceDir);
  if (resolveToolCompressionConfig(agent.config?.toolCompression).dedupCrossTurn) {
    evictDuplicateToolOutputs(agent.history);
  }
  const split = findCompactionSplit(agent);
  if (!split) {
    return { compacted: false, staleEvicted: staleRes.evictedCount };
  }
  const { older, recent, totalTokens } = split;
  const useLLM = options.useLLM ?? Boolean(agent.config?.llmCompaction);

  if (useLLM && (agent.router?.chat || agent.provider?.chat)) {
    try {
      const transcript = older.map((m: any) => {
        if (m.role === 'tool') return `Tool(${m.name}): ${String(m.content || '').slice(0, 400)}`;
        return `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${String(m.content || '').slice(0, 800)}`;
      }).join('\n');

      const chatParams = {
        model: options.model || agent.config?.model,
        systemPrompt: 'Summarize this earlier conversation concisely. Preserve exact file paths, symbol names, key decisions, errors resolved, and pending tasks.',
        messages: [{ role: 'user' as const, content: transcript.slice(0, 16000) }],
        temperature: 0.1
      };
      const res = agent.router?.chat
        ? await agent.router.chat(agent.provider, chatParams)
        : await agent.provider!.chat(chatParams);

      const summary = String(res?.content || '').trim();
      if (summary) {
        agent.history = [{
          role: 'user',
          content: `[LLM-Compacted Earlier Context (${older.length} turns)]\n${summary}`
        }, ...recent];
        agent.lastContextUsage = null;
        log.debug(`LLM-compacted history from ${older.length + recent.length} to ${agent.history.length} messages`);
        return { compacted: true, mode: 'llm', staleEvicted: staleRes.evictedCount };
      }
    } catch (err: any) {
      log.warn(`LLM compaction failed, falling back to heuristic compaction: ${err.message}`);
    }
  }

  applyHeuristicCompaction(agent, older, recent, totalTokens);
  return { compacted: true, mode: 'heuristic', staleEvicted: staleRes.evictedCount };
}
