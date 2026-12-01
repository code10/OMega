import { cosineSimilarity } from '../vectorStore.js';
import type { EmbeddingService } from '../embeddingService.js';
import type { OMAgent } from '../agent.js';
import type { ApprovalChannel } from './toolPipeline.js';
import { ToolExecutionPipeline } from './toolPipeline.js';
import type { ConfirmCommandHandler } from '../types.js';

export interface FastPathExecuteContext {
  agent: OMAgent;
  prompt: string;
  match: RegExpMatchArray | null;
  routeId: string;
  confidence: number;
  strategy: 'pattern' | 'semantic';
}

export interface FastPathExecuteResult {
  content: string;
  data?: unknown;
  success?: boolean;
}

export interface FastPathRoute {
  id: string;
  description?: string;
  /** Whole-string anchored regex patterns (checked first, confidence = 1.0). */
  patterns?: RegExp[];
  /** Representative natural-language examples for semantic embedding matching. */
  examples?: string[];
  /** Minimum cosine similarity for semantic match (default: 0.85). */
  threshold?: number;
  /** Minimum margin between #1 and #2 semantic route to avoid ambiguity (default: 0.12). */
  minMargin?: number;
  /** Whether this route mutates state; if true, requires ApprovalChannel confirmation (default: false). */
  mutates?: boolean;
  /** Optional guardrail validator; returning false rejects the fast-path and falls back to the LLM. */
  validate?: (prompt: string, match: RegExpMatchArray | null) => boolean;
  /** Deterministic handler executed with 0 LLM tokens. */
  execute: (ctx: FastPathExecuteContext) => Promise<FastPathExecuteResult | string> | FastPathExecuteResult | string;
}

export interface FastPathConfig {
  enabled?: boolean;
  maxPromptLength?: number;
  defaultThreshold?: number;
  defaultMargin?: number;
  includeBuiltins?: boolean;
}

export type FastPathRejectionReason =
  | 'disabled'
  | 'slash_command'
  | 'too_long'
  | 'multi_line'
  | 'complex_prompt'
  | 'low_confidence'
  | 'ambiguous_margin'
  | 'validation_failed'
  | 'no_match';

export interface FastPathMatchResult {
  matched: boolean;
  route?: FastPathRoute;
  strategy?: 'pattern' | 'semantic';
  confidence?: number;
  margin?: number;
  regexMatch?: RegExpMatchArray | null;
  rejectedReason?: FastPathRejectionReason;
}

export interface FastPathRunOutcome {
  handled: boolean;
  routeId?: string;
  strategy?: 'pattern' | 'semantic';
  confidence?: number;
  content?: string;
  data?: unknown;
  success?: boolean;
  durationMs?: number;
  rejectedReason?: FastPathRejectionReason;
}

/**
 * Guardrail 1: Compound / multi-step / open-ended reasoning cues that must
 * always fall through to the full LLM ReAct loop.
 */
const COMPLEXITY_CUE_RE = /\b(and\s+then|and\s+also|also|because|explain|why|how\s+does|how\s+do|fix|refactor|debug|compare|implement|create|build|delete|remove|write|update|edit|patch|optimize|review|analyze|summarize|translate|rewrite|help\s+me)\b/i;

function createBuiltinRoutes(): FastPathRoute[] {
  return [
    {
      id: 'builtin:current_time',
      description: 'Return current local and ISO timestamp with 0 LLM tokens',
      mutates: false,
      patterns: [
        /^(?:what(?:'s|\s+is)?\s+the\s+)?(?:current\s+)?(?:time|date(?:\s+and\s+time)?)(?:\s+is\s+it)?(?:\s+right\s+now|\s+now)?\s*\??$/i,
        /^what\s+time\s+is\s+it\s*\??$/i
      ],
      execute: async ({ agent }) => {
        if (agent.skills?.has?.('get_current_time')) {
          const res = await agent.skills.execute('get_current_time', {}, {
            config: agent.config,
            memory: agent.memory,
            agent,
            execution: agent.execution
          });
          if (res?.success !== false) {
            const local = String(res.local || res.iso || new Date().toLocaleString());
            return { content: `Current time: ${local}`, data: res };
          }
        }
        const now = new Date();
        return { content: `Current time: ${now.toLocaleString()} (${now.toISOString()})`, data: { iso: now.toISOString() } };
      }
    },
    {
      id: 'builtin:git_status',
      description: 'Return repository git status with 0 LLM tokens',
      mutates: false,
      patterns: [
        /^(?:please\s+)?(?:show|check|run|get)?\s*git\s+status\s*\??$/i,
        /^(?:what(?:'s|\s+is)?\s+my\s+)?current\s+git\s+(?:status|branch)\s*\??$/i
      ],
      validate: (_prompt) => true,
      execute: async ({ agent }) => {
        if (!agent.git?.isGitRepo?.()) {
          return { content: 'Current workspace is not a git repository.', data: { isGitRepo: false } };
        }
        const branch = agent.git.getCurrentBranch();
        const status = agent.git.getStatus();
        const files = Array.isArray(status?.files) ? status.files : [];
        if (files.length === 0) {
          return { content: `On branch \`${branch}\` — working tree clean.`, data: { branch, clean: true, files: [] } };
        }
        const preview = files
          .slice(0, 20)
          .map((f: any) => `- \`${f.status}\` ${f.path}`)
          .join('\n');
        const extra = files.length > 20 ? `\n… and ${files.length - 20} more.` : '';
        return {
          content: `On branch \`${branch}\` (${files.length} changed file${files.length === 1 ? '' : 's'}):\n${preview}${extra}`,
          data: { branch, clean: false, files }
        };
      }
    },
    {
      id: 'builtin:system_info',
      description: 'Return host OS, CPU, and RAM summary with 0 LLM tokens',
      mutates: false,
      patterns: [
        /^(?:please\s+)?(?:show|check|get)?\s*(?:my\s+)?system\s+(?:info|information|specs)\s*\??$/i
      ],
      execute: async ({ agent }) => {
        if (agent.skills?.has?.('get_system_info')) {
          const res = await agent.skills.execute('get_system_info', {}, {
            config: agent.config,
            memory: agent.memory,
            agent,
            execution: agent.execution
          });
          if (res?.success !== false) {
            return {
              content: `System: ${res.platform || process.platform} (${res.arch || process.arch}) · Node ${res.nodeVersion || process.version} · CPUs: ${res.cpus ?? 'n/a'} · Memory: ${res.freeMemory || 'n/a'} free / ${res.totalMemory || 'n/a'} total`,
              data: res
            };
          }
        }
        return {
          content: `System: ${process.platform} (${process.arch}) · Node ${process.version}`,
          data: { platform: process.platform, arch: process.arch, nodeVersion: process.version }
        };
      }
    }
  ];
}

/**
 * Deterministic-first FastPathRouter sitting in front of the ReAct LLM loop.
 *
 * Enforces 5 guardrails to prevent false-positive short-circuits:
 *   1. Complexity & multi-step rejection gate (length, multi-line, reasoning/compound cues)
 *   2. Dual semantic threshold: high absolute confidence (>= 0.85) + clear margin (>= 0.12)
 *   3. Anchored whole-string pattern priority + optional per-route validate() hook
 *   4. Read-only default; mutating routes require ApprovalChannel confirmation
 *   5. Transparent escape hatch (disableFastPath) + RunEventBus observability
 */
export class FastPathRouter {
  private _enabled: boolean;
  private _maxPromptLength: number;
  private _defaultThreshold: number;
  private _defaultMargin: number;
  private _embeddingService: EmbeddingService | null;
  private _routes: Map<string, FastPathRoute>;

  constructor(config: FastPathConfig = {}, options: { embeddingService?: EmbeddingService | null } = {}) {
    this._enabled = config.enabled === true;
    this._maxPromptLength = Math.max(20, Number(config.maxPromptLength ?? 120));
    this._defaultThreshold = typeof config.defaultThreshold === 'number' ? config.defaultThreshold : 0.85;
    this._defaultMargin = typeof config.defaultMargin === 'number' ? config.defaultMargin : 0.12;
    this._embeddingService = options.embeddingService || null;
    this._routes = new Map();

    if (config.includeBuiltins !== false) {
      for (const route of createBuiltinRoutes()) {
        this._routes.set(route.id, route);
      }
    }
  }

  isEnabled(): boolean {
    return this._enabled;
  }

  setEnabled(enabled: boolean): void {
    this._enabled = Boolean(enabled);
  }

  register(route: FastPathRoute): this {
    if (!route?.id || typeof route.execute !== 'function') {
      throw new Error('FastPathRoute requires an id and execute() handler');
    }
    this._routes.set(route.id, route);
    this._enabled = true;
    return this;
  }

  unregister(routeId: string): boolean {
    return this._routes.delete(routeId);
  }

  listRoutes(): FastPathRoute[] {
    return Array.from(this._routes.values());
  }

  /**
   * Guardrail 1: Fast pre-filter rejecting long, multi-line, slash-command, or compound/reasoning prompts.
   */
  checkEligibility(prompt: string): { eligible: boolean; reason?: FastPathRejectionReason } {
    if (!this._enabled) return { eligible: false, reason: 'disabled' };
    const trimmed = String(prompt || '').trim();
    if (!trimmed) return { eligible: false, reason: 'no_match' };
    if (trimmed.startsWith('/')) return { eligible: false, reason: 'slash_command' };
    if (/[\r\n]/.test(trimmed)) return { eligible: false, reason: 'multi_line' };
    if (trimmed.length > this._maxPromptLength) return { eligible: false, reason: 'too_long' };
    if (COMPLEXITY_CUE_RE.test(trimmed)) return { eligible: false, reason: 'complex_prompt' };
    return { eligible: true };
  }

  /**
   * Match a prompt against registered fast-path routes with all confidence, margin, and validation guardrails.
   */
  async match(prompt: string): Promise<FastPathMatchResult> {
    const eligibility = this.checkEligibility(prompt);
    if (!eligibility.eligible) {
      return { matched: false, rejectedReason: eligibility.reason };
    }

    const trimmed = prompt.trim();
    const routes = Array.from(this._routes.values());

    // Guardrail 3: Whole-string anchored pattern matching first (confidence = 1.0)
    let sawValidationFailure = false;
    for (const route of routes) {
      if (!Array.isArray(route.patterns) || route.patterns.length === 0) continue;
      for (const re of route.patterns) {
        const m = trimmed.match(re);
        if (m) {
          if (typeof route.validate === 'function' && !route.validate(trimmed, m)) {
            sawValidationFailure = true;
            continue;
          }
          return {
            matched: true,
            route,
            strategy: 'pattern',
            confidence: 1.0,
            margin: 1.0,
            regexMatch: m
          };
        }
      }
    }

    // Guardrail 2: Semantic matching with dual threshold (high confidence + clear margin)
    const semanticRoutes = routes.filter((r) => Array.isArray(r.examples) && r.examples.length > 0);
    if (semanticRoutes.length > 0 && this._embeddingService) {
      const promptVec = await this._embeddingService.embed(trimmed);
      const scored: Array<{ route: FastPathRoute; score: number }> = [];

      for (const route of semanticRoutes) {
        const exampleVecs = await this._embeddingService.embedMany(route.examples!);
        let best = -1;
        for (const exVec of exampleVecs) {
          const sim = cosineSimilarity(promptVec, exVec);
          if (sim > best) best = sim;
        }
        scored.push({ route, score: best });
      }

      scored.sort((a, b) => b.score - a.score);
      const top = scored[0];
      const second = scored[1];
      const threshold = top.route.threshold ?? this._defaultThreshold;
      const minMargin = top.route.minMargin ?? this._defaultMargin;
      const margin = second ? top.score - second.score : top.score;

      if (top.score < threshold) {
        return { matched: false, confidence: top.score, margin, rejectedReason: 'low_confidence' };
      }
      if (second && margin < minMargin) {
        return { matched: false, confidence: top.score, margin, rejectedReason: 'ambiguous_margin' };
      }
      if (typeof top.route.validate === 'function' && !top.route.validate(trimmed, null)) {
        return { matched: false, confidence: top.score, margin, rejectedReason: 'validation_failed' };
      }

      return {
        matched: true,
        route: top.route,
        strategy: 'semantic',
        confidence: top.score,
        margin,
        regexMatch: null
      };
    }

    return { matched: false, rejectedReason: sawValidationFailure ? 'validation_failed' : 'no_match' };
  }

  /**
   * Attempt to handle a prompt deterministically. Returns `{ handled: false }` whenever
   * any guardrail rejects the match so the caller seamlessly falls through to the LLM.
   */
  async tryHandle(
    agent: OMAgent,
    prompt: string,
    options: {
      runId?: string;
      confirmCommand?: ConfirmCommandHandler | null;
      approvalChannel?: ApprovalChannel | null;
    } = {}
  ): Promise<FastPathRunOutcome> {
    const startedAt = Date.now();
    const matchRes = await this.match(prompt);
    if (!matchRes.matched || !matchRes.route) {
      return { handled: false, rejectedReason: matchRes.rejectedReason };
    }

    const route = matchRes.route;

    // Guardrail 4: Mutating routes must pass through ApprovalChannel (never bypass safety)
    if (route.mutates) {
      const resolvedConfirm = options.confirmCommand || agent.options.confirmCommand || agent.confirmCommand || null;
      const channel = ToolExecutionPipeline.resolveApprovalChannel(resolvedConfirm, options.approvalChannel);
      if (!channel) {
        agent.eventBus?.publish('approval_decision', {
          toolName: `fast_path:${route.id}`,
          approved: false,
          channel: 'none',
          reason: 'no_handler'
        }, { sessionId: agent.sessionId, runId: options.runId });
        return {
          handled: true,
          routeId: route.id,
          strategy: matchRes.strategy,
          confidence: matchRes.confidence,
          success: false,
          content: `Fast-path route '${route.id}' mutates state and requires human approval, but no confirmation handler is attached.`,
          durationMs: Date.now() - startedAt
        };
      }
      const approved = await channel.requestApproval({
        tool: `fast_path:${route.id}`,
        args: { prompt },
        prompt
      });
      agent.eventBus?.publish('approval_decision', {
        toolName: `fast_path:${route.id}`,
        approved,
        channel: channel.name
      }, { sessionId: agent.sessionId, runId: options.runId });
      if (!approved) {
        return {
          handled: true,
          routeId: route.id,
          strategy: matchRes.strategy,
          confidence: matchRes.confidence,
          success: false,
          content: `Fast-path route '${route.id}' was denied by user confirmation.`,
          durationMs: Date.now() - startedAt
        };
      }
    }

    const raw = await route.execute({
      agent,
      prompt: prompt.trim(),
      match: matchRes.regexMatch || null,
      routeId: route.id,
      confidence: matchRes.confidence ?? 1.0,
      strategy: matchRes.strategy || 'pattern'
    });
    const normalized: FastPathExecuteResult = typeof raw === 'string' ? { content: raw, success: true } : raw;
    const durationMs = Date.now() - startedAt;

    // Guardrail 5: Transparent observability on RunEventBus
    agent.eventBus?.publish('fast_path_hit', {
      routeId: route.id,
      strategy: matchRes.strategy,
      confidence: matchRes.confidence,
      zeroToken: true,
      durationMs,
      success: normalized.success !== false
    }, { sessionId: agent.sessionId, runId: options.runId, provider: 'fast-path', model: route.id });

    return {
      handled: true,
      routeId: route.id,
      strategy: matchRes.strategy,
      confidence: matchRes.confidence,
      content: normalized.content,
      data: normalized.data,
      success: normalized.success !== false,
      durationMs
    };
  }
}
