import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ToolTelemetryStats {
  calls: number;
  failures: number;
  retries: number;
  totalDurationMs: number;
}

export interface RunTelemetryRecord {
  runId: string;
  timestamp: string;
  provider: string;
  model: string;
  workspaceDir?: string;
  durationMs: number;
  steps: number;
  success: boolean;
  aborted?: boolean;
  promptTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  compactionCount: number;
  staleReadsEvicted: number;
  peakContextChars: number;
  toolCalls: number;
  toolFailures: number;
  toolRetries: number;
  perTool: Record<string, ToolTelemetryStats>;
}

export interface TelemetryRecommendation {
  area: 'prompt_cache' | 'compaction' | 'tool_retries' | 'general';
  severity: 'info' | 'warn';
  message: string;
  suggestion: string;
}

export interface TelemetrySummary {
  totalRuns: number;
  successfulRuns: number;
  successRate: number;
  avgDurationMs: number;
  avgSteps: number;
  promptTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  completionTokens: number;
  overallCacheHitRate: number;
  multiStepCacheHitRate: number;
  compactionRuns: number;
  totalCompactions: number;
  avgCompactionsPerRun: number;
  totalStaleReadsEvicted: number;
  maxPeakContextChars: number;
  totalToolCalls: number;
  totalToolFailures: number;
  totalToolRetries: number;
  toolFailureRate: number;
  topFailingTools: Array<{ tool: string; calls: number; failures: number; failureRate: number }>;
  topRetryingTools: Array<{ tool: string; calls: number; retries: number; avgDurationMs: number }>;
  byProvider: Record<string, { runs: number; promptTokens: number; cachedTokens: number; cacheHitRate: number; avgDurationMs: number }>;
  recommendations: TelemetryRecommendation[];
}

/**
 * Resolve the 100% local telemetry JSONL path (never transmitted over the network).
 */
export function resolveTelemetryPath(customPath?: string): string {
  if (customPath && customPath.trim()) return path.resolve(customPath);
  if (process.env.OM_TELEMETRY_FILE && process.env.OM_TELEMETRY_FILE.trim()) {
    return path.resolve(process.env.OM_TELEMETRY_FILE);
  }
  return path.join(os.homedir(), '.omega', 'telemetry.jsonl');
}

export function computeCacheHitRate(promptTokens: number, cachedTokens: number): number {
  const cached = Math.max(0, Number(cachedTokens) || 0);
  const prompt = Math.max(0, Number(promptTokens) || 0);
  if (cached === 0) return 0;
  // Anthropic reports uncached input_tokens separately from cache_read_input_tokens,
  // while OpenAI/Gemini include cached tokens inside prompt_tokens.
  const denom = Math.max(prompt, cached);
  return denom > 0 ? Math.min(1, cached / denom) : 0;
}

export function recordRunTelemetry(record: RunTelemetryRecord, customPath?: string): void {
  if (!customPath) {
    if (process.env.OM_TELEMETRY === '0' || process.env.OM_TELEMETRY === 'false') {
      return;
    }
    if (process.env.NODE_TEST_CONTEXT) {
      return;
    }
  }
  try {
    const filePath = resolveTelemetryPath(customPath);
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
  } catch {
    // Telemetry is strictly best-effort and must never fail a run
  }
}

export function readTelemetryRecords(options: {
  filePath?: string;
  sinceDays?: number;
  limit?: number;
} = {}): RunTelemetryRecord[] {
  const filePath = resolveTelemetryPath(options.filePath);
  if (!fs.existsSync(filePath)) return [];

  const cutoffMs = typeof options.sinceDays === 'number' && options.sinceDays > 0
    ? Date.now() - options.sinceDays * 24 * 60 * 60 * 1000
    : 0;

  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const records: RunTelemetryRecord[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed) as RunTelemetryRecord;
      if (!rec || typeof rec !== 'object' || !rec.runId) continue;
      if (cutoffMs > 0) {
        const ts = Date.parse(rec.timestamp || '');
        if (Number.isFinite(ts) && ts < cutoffMs) continue;
      }
      records.push(rec);
    } catch {
      // Skip malformed line
    }
  }

  if (typeof options.limit === 'number' && options.limit > 0 && records.length > options.limit) {
    return records.slice(-options.limit);
  }
  return records;
}

export function resetTelemetry(customPath?: string): boolean {
  const filePath = resolveTelemetryPath(customPath);
  if (!fs.existsSync(filePath)) return false;
  fs.rmSync(filePath, { force: true });
  return true;
}

export function summarizeTelemetry(records: RunTelemetryRecord[]): TelemetrySummary {
  const totalRuns = records.length;
  let successfulRuns = 0;
  let totalDurationMs = 0;
  let totalSteps = 0;
  let promptTokens = 0;
  let cachedTokens = 0;
  let cacheCreationTokens = 0;
  let completionTokens = 0;
  let multiStepPrompt = 0;
  let multiStepCached = 0;
  let compactionRuns = 0;
  let totalCompactions = 0;
  let totalStaleReadsEvicted = 0;
  let maxPeakContextChars = 0;
  let totalToolCalls = 0;
  let totalToolFailures = 0;
  let totalToolRetries = 0;

  const aggTools = new Map<string, ToolTelemetryStats>();
  const aggProviders = new Map<string, { runs: number; promptTokens: number; cachedTokens: number; totalDurationMs: number }>();

  for (const r of records) {
    if (r.success) successfulRuns += 1;
    totalDurationMs += Number(r.durationMs || 0);
    totalSteps += Number(r.steps || 0);
    const pTok = Number(r.promptTokens || 0);
    const cTok = Number(r.cachedTokens || 0);
    promptTokens += pTok;
    cachedTokens += cTok;
    cacheCreationTokens += Number(r.cacheCreationTokens || 0);
    completionTokens += Number(r.completionTokens || 0);
    if ((r.steps || 0) >= 2) {
      multiStepPrompt += pTok;
      multiStepCached += cTok;
    }

    const comp = Number(r.compactionCount || 0);
    if (comp > 0) compactionRuns += 1;
    totalCompactions += comp;
    totalStaleReadsEvicted += Number(r.staleReadsEvicted || 0);
    maxPeakContextChars = Math.max(maxPeakContextChars, Number(r.peakContextChars || 0));

    totalToolCalls += Number(r.toolCalls || 0);
    totalToolFailures += Number(r.toolFailures || 0);
    totalToolRetries += Number(r.toolRetries || 0);

    for (const [toolName, st] of Object.entries(r.perTool || {})) {
      const cur = aggTools.get(toolName) || { calls: 0, failures: 0, retries: 0, totalDurationMs: 0 };
      cur.calls += Number(st.calls || 0);
      cur.failures += Number(st.failures || 0);
      cur.retries += Number(st.retries || 0);
      cur.totalDurationMs += Number(st.totalDurationMs || 0);
      aggTools.set(toolName, cur);
    }

    const provKey = r.provider || 'unknown';
    const pCur = aggProviders.get(provKey) || { runs: 0, promptTokens: 0, cachedTokens: 0, totalDurationMs: 0 };
    pCur.runs += 1;
    pCur.promptTokens += pTok;
    pCur.cachedTokens += cTok;
    pCur.totalDurationMs += Number(r.durationMs || 0);
    aggProviders.set(provKey, pCur);
  }

  const overallCacheHitRate = computeCacheHitRate(promptTokens, cachedTokens);
  const multiStepCacheHitRate = computeCacheHitRate(multiStepPrompt, multiStepCached);
  const avgDurationMs = totalRuns > 0 ? Math.round(totalDurationMs / totalRuns) : 0;
  const avgSteps = totalRuns > 0 ? Number((totalSteps / totalRuns).toFixed(2)) : 0;
  const avgCompactionsPerRun = totalRuns > 0 ? Number((totalCompactions / totalRuns).toFixed(2)) : 0;
  const toolFailureRate = totalToolCalls > 0 ? totalToolFailures / totalToolCalls : 0;

  const topFailingTools = Array.from(aggTools.entries())
    .filter(([, st]) => st.failures > 0)
    .map(([tool, st]) => ({
      tool,
      calls: st.calls,
      failures: st.failures,
      failureRate: st.calls > 0 ? st.failures / st.calls : 0
    }))
    .sort((a, b) => b.failures - a.failures || b.failureRate - a.failureRate)
    .slice(0, 5);

  const topRetryingTools = Array.from(aggTools.entries())
    .filter(([, st]) => st.retries > 0)
    .map(([tool, st]) => ({
      tool,
      calls: st.calls,
      retries: st.retries,
      avgDurationMs: st.calls > 0 ? Math.round(st.totalDurationMs / st.calls) : 0
    }))
    .sort((a, b) => b.retries - a.retries)
    .slice(0, 5);

  const byProvider: TelemetrySummary['byProvider'] = {};
  for (const [prov, st] of aggProviders.entries()) {
    byProvider[prov] = {
      runs: st.runs,
      promptTokens: st.promptTokens,
      cachedTokens: st.cachedTokens,
      cacheHitRate: computeCacheHitRate(st.promptTokens, st.cachedTokens),
      avgDurationMs: st.runs > 0 ? Math.round(st.totalDurationMs / st.runs) : 0
    };
  }

  const recommendations: TelemetryRecommendation[] = [];

  if (totalRuns === 0) {
    recommendations.push({
      area: 'general',
      severity: 'info',
      message: 'No local runs recorded yet.',
      suggestion: 'Use OMega on a few real tasks and re-run `om telemetry` to inspect cache hit rates, compaction frequency, and tool retry hotspots.'
    });
  } else {
    if (multiStepPrompt >= 4000 && multiStepCacheHitRate < 0.35) {
      recommendations.push({
        area: 'prompt_cache',
        severity: 'warn',
        message: `Low multi-step prompt-cache hit rate (${(multiStepCacheHitRate * 100).toFixed(1)}%).`,
        suggestion: 'Check whether dynamic text, volatile memory blocks, or tool list changes are mutating the system prefix between turns.'
      });
    } else if (multiStepPrompt >= 4000 && multiStepCacheHitRate >= 0.65) {
      recommendations.push({
        area: 'prompt_cache',
        severity: 'info',
        message: `Healthy multi-step prompt-cache hit rate (${(multiStepCacheHitRate * 100).toFixed(1)}%).`,
        suggestion: 'Prefix stability is working well.'
      });
    }

    if (avgCompactionsPerRun >= 2.0) {
      recommendations.push({
        area: 'compaction',
        severity: 'warn',
        message: `High compaction frequency (${avgCompactionsPerRun} compactions/run).`,
        suggestion: 'Raise `compactionThresholdTokens` or `compactionThresholdChars` slightly, or keep `offload_cache` enabled so large tool outputs do not trigger repeated compaction.'
      });
    }

    if (topFailingTools.length > 0 && topFailingTools[0].failureRate >= 0.25 && topFailingTools[0].failures >= 3) {
      const top = topFailingTools[0];
      recommendations.push({
        area: 'tool_retries',
        severity: 'warn',
        message: `Tool '${top.tool}' failed ${top.failures}/${top.calls} calls (${(top.failureRate * 100).toFixed(0)}%).`,
        suggestion: `Inspect '${top.tool}' error patterns and tighten argument schemas or transient-error retry classification.`
      });
    }

    if (totalToolRetries >= 5 && topRetryingTools.length > 0) {
      const top = topRetryingTools[0];
      recommendations.push({
        area: 'tool_retries',
        severity: 'info',
        message: `Tool '${top.tool}' triggered ${top.retries} automatic transient retries.`,
        suggestion: 'Verify whether these are true transient network/lock errors or deterministic errors that should fail fast.'
      });
    }
  }

  return {
    totalRuns,
    successfulRuns,
    successRate: totalRuns > 0 ? successfulRuns / totalRuns : 0,
    avgDurationMs,
    avgSteps,
    promptTokens,
    cachedTokens,
    cacheCreationTokens,
    completionTokens,
    overallCacheHitRate,
    multiStepCacheHitRate,
    compactionRuns,
    totalCompactions,
    avgCompactionsPerRun,
    totalStaleReadsEvicted,
    maxPeakContextChars,
    totalToolCalls,
    totalToolFailures,
    totalToolRetries,
    toolFailureRate,
    topFailingTools,
    topRetryingTools,
    byProvider,
    recommendations
  };
}

export function formatTelemetryReport(summary: TelemetrySummary): string {
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const lines: string[] = [
    'OMega Local Dogfooding Telemetry',
    '================================',
    `Runs:            ${summary.totalRuns} (${summary.successfulRuns} succeeded, ${pct(summary.successRate)})`,
    `Avg Steps/Run:   ${summary.avgSteps}  |  Avg Duration: ${(summary.avgDurationMs / 1000).toFixed(2)}s`,
    `Tokens:          prompt=${summary.promptTokens.toLocaleString()}  cached=${summary.cachedTokens.toLocaleString()}  completion=${summary.completionTokens.toLocaleString()}`,
    `Cache Hit Rate:  overall=${pct(summary.overallCacheHitRate)}  multi-step=${pct(summary.multiStepCacheHitRate)}`,
    `Compaction:      ${summary.totalCompactions} total across ${summary.compactionRuns} run(s) (avg ${summary.avgCompactionsPerRun}/run, stale reads evicted=${summary.totalStaleReadsEvicted})`,
    `Tools:           calls=${summary.totalToolCalls}  failures=${summary.totalToolFailures} (${pct(summary.toolFailureRate)})  retries=${summary.totalToolRetries}`
  ];

  const providers = Object.entries(summary.byProvider);
  if (providers.length > 0) {
    lines.push('', 'By Provider:');
    for (const [prov, st] of providers) {
      lines.push(`  - ${prov}: ${st.runs} run(s), cache=${pct(st.cacheHitRate)}, avg=${(st.avgDurationMs / 1000).toFixed(2)}s`);
    }
  }

  if (summary.topFailingTools.length > 0) {
    lines.push('', 'Top Failing Tools:');
    for (const t of summary.topFailingTools) {
      lines.push(`  - ${t.tool}: ${t.failures}/${t.calls} failed (${pct(t.failureRate)})`);
    }
  }

  if (summary.topRetryingTools.length > 0) {
    lines.push('', 'Top Retrying Tools:');
    for (const t of summary.topRetryingTools) {
      lines.push(`  - ${t.tool}: ${t.retries} retries across ${t.calls} calls (avg ${t.avgDurationMs}ms)`);
    }
  }

  if (summary.recommendations.length > 0) {
    lines.push('', 'Tuning Recommendations:');
    for (const rec of summary.recommendations) {
      const tag = rec.severity === 'warn' ? '[WARN]' : '[INFO]';
      lines.push(`  ${tag} (${rec.area}) ${rec.message}`);
      lines.push(`         -> ${rec.suggestion}`);
    }
  }

  return lines.join('\n');
}
