import { estimateMessagesTokens } from '../../tokenizer.js';
import type { ExecutionPhase } from '../router.js';

export type ComplexityLevel = 'simple' | 'moderate' | 'complex';

export interface PhaseClassificationContext {
  step?: number;
  isPlanMode?: boolean;
  prompt?: string;
  history?: Array<{ role?: string; toolCalls?: Array<{ name?: string }> }>;
  mutatedFilesCount?: number;
  lastVerificationFailed?: boolean;
}

export function isLocalProvider(providerName?: string): boolean {
  const p = (providerName || '').toLowerCase();
  return ['local', 'ollama', 'lmstudio', 'vllm', 'mock'].includes(p);
}

export function isTerminalKeyError(err: any): boolean {
  if (!err) return false;
  const status = Number(err.status ?? err.statusCode ?? 0);
  if (status === 401 || status === 402) return true;
  const msg = String(err.message || '').toLowerCase();
  return (
    msg.includes('invalid_api_key') ||
    msg.includes('invalid api key') ||
    msg.includes('credits exhausted') ||
    msg.includes('no credits remaining') ||
    msg.includes('insufficient balance') ||
    msg.includes('insufficient_quota') ||
    msg.includes('billing_hard_limit_reached') ||
    msg.includes('account_deactivated') ||
    msg.includes('key revoked')
  );
}

export function isOverloadError(err: any): boolean {
  if (!err) return false;
  const status = Number(err.status ?? err.statusCode ?? 0);
  const msg = (err.message || String(err)).toLowerCase();
  return (
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 529 ||
    msg.includes('overloaded') ||
    msg.includes('high demand') ||
    msg.includes('service unavailable')
  );
}

export function isRateLimitError(err: any): boolean {
  if (!err) return false;
  if (isTerminalKeyError(err)) return false;
  const msg = (err.message || String(err)).toLowerCase();
  return (
    err.status === 429 ||
    err.code === 'RATE_LIMIT_EXCEEDED' ||
    /\b429\b/.test(msg) ||
    msg.includes('rate limit') ||
    msg.includes('rate_limit') ||
    msg.includes('quota exceeded') ||
    msg.includes('quota limit') ||
    msg.includes('resource_exhausted') ||
    msg.includes('too many requests')
  );
}

export function isContextLimitError(err: any): boolean {
  if (!err) return false;
  const msg = (err.message || String(err)).toLowerCase();
  return (
    msg.includes('context_length_exceeded') ||
    msg.includes('context length') ||
    msg.includes('context window') ||
    msg.includes('maximum context') ||
    msg.includes('token limit') ||
    msg.includes('too many tokens') ||
    msg.includes('prompt is too long') ||
    msg.includes('max_tokens') ||
    err.code === 'CONTEXT_LIMIT_EXCEEDED' ||
    err.status === 413
  );
}

export function estimateCost(providerName: string, modelName: string, usage: Record<string, any> = {}): number {
  if (isLocalProvider(providerName)) return 0;
  const prompt = Number(usage.promptTokens ?? usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokenCount ?? 0) || 0;
  const completion = Number(usage.completionTokens ?? usage.completion_tokens ?? usage.output_tokens ?? usage.candidatesTokenCount ?? 0) || 0;
  const m = (modelName || '').toLowerCase();
  let inPerM = 0.5;
  let outPerM = 1.5;
  if (m.includes(':free') || m.includes('/free')) { inPerM = 0; outPerM = 0; }
  else if (m.includes('opus')) { inPerM = 15; outPerM = 75; }
  else if (m.includes('sonnet') || m.includes('fable') || (m.includes('gpt-4o') && !m.includes('mini'))) { inPerM = 3; outPerM = 15; }
  else if (m.includes('pro')) { inPerM = 1.25; outPerM = 5; }
  else if (m.includes('deepseek-reasoner') || m.includes('deepseek-r1')) { inPerM = 0.55; outPerM = 2.19; }
  else if (m.includes('deepseek')) { inPerM = 0.27; outPerM = 1.1; }
  else if (m.includes('flash-lite') || m.includes('mini') || m.includes('glm-4.5-flash')) { inPerM = 0.1; outPerM = 0.4; }
  else if (m.includes('flash')) { inPerM = 0.15; outPerM = 0.6; }
  return (prompt * inPerM + completion * outPerM) / 1_000_000;
}

export function classifyComplexity(chatParams: Record<string, any> = {}): ComplexityLevel {
  const messages = chatParams.messages || [];
  const last = messages[messages.length - 1];
  const userMsg = [...messages].reverse().find((m) => m.role === 'user');
  const text = String(userMsg?.content || '');

  let score = 0;
  const { estimatedTokens } = estimateMessagesTokens(messages, chatParams.systemPrompt);
  if (estimatedTokens > 1500) score += 2;
  else if (estimatedTokens > 400) score += 1;

  if (/```|Error:|at\s+\S+\s*\(|function\s+\w+|class\s+\w+/.test(text)) score += 2;
  if (/\b(architect|refactor|debug|security|audit|plan|analyze|compare|multi-step|implement|migrate)\b/i.test(text)) score += 2;

  const lastContent = String(last?.content || '');
  if (last?.role === 'tool' && (lastContent.includes('"success":false') || lastContent.includes('Error'))) {
    score += 3;
  } else if (last?.role === 'tool' && lastContent.length < 1800 && score < 2) {
    return 'simple';
  }

  if (messages.length > 8) score += 1;
  if (Array.isArray(chatParams.tools) && chatParams.tools.length > 12) score += 1;

  if (score >= 3) return 'complex';
  if (score <= 0 && messages.length <= 2 && text.length < 180) return 'simple';
  return 'moderate';
}

const READ_TOOLS = new Set([
  'read_file', 'list_dir', 'search_files', 'file_outline', 'go_to_definition',
  'find_references', 'repo_map', 'git_status', 'git_diff', 'read_memory', 'search_memory'
]);
const WRITE_TOOLS = new Set(['write_file', 'patch_file', 'delete_file', 'move_file']);

export function classifyExecutionPhase(ctx: PhaseClassificationContext = {}): ExecutionPhase {
  if (ctx.isPlanMode) return 'plan';
  if (ctx.lastVerificationFailed) return 'verify';

  const step = Number(ctx.step || 1);
  const history = Array.isArray(ctx.history) ? ctx.history : [];
  const lastAssistant = [...history].reverse().find((m) => m?.role === 'assistant');
  const lastToolCalls = Array.isArray(lastAssistant?.toolCalls) ? (lastAssistant.toolCalls as Array<Record<string, unknown>>) : [];

  if (step === 1) {
    const p = String(ctx.prompt || '');
    if (/\b(architect|architecture|design|plan|rfc|migration|refactor strategy|root cause|investigate)\b/i.test(p)) {
      return 'plan';
    }
    return 'explore';
  }

  if (lastToolCalls.length > 0) {
    const names = lastToolCalls.map((tc) => String(tc?.name || ''));
    if (names.some((n) => n === 'exec_command' || n === 'get_diagnostics' || n === 'get_workspace_diagnostics')) {
      return 'verify';
    }
    if (names.some((n) => WRITE_TOOLS.has(n))) {
      return 'edit';
    }
    if (names.every((n) => READ_TOOLS.has(n)) && !ctx.mutatedFilesCount) {
      return 'explore';
    }
  }

  if ((ctx.mutatedFilesCount || 0) > 0) return 'edit';
  return 'synthesize';
}
