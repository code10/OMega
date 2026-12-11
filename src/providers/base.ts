import type {
  ModelInfo,
  ProviderChatOptions,
  ProviderChatResult,
  ProviderConstructorOptions,
  ProviderLike,
  TokenUsage
} from '../types.js';

export interface NormalizedTokenUsage extends TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens: number;
}

/**
 * Normalize provider-specific usage payloads (OpenAI Chat/Responses, Anthropic Messages,
 * Gemini usageMetadata, and LocalDirect worker stats) into a single canonical shape
 * with backward-compatible snake_case aliases.
 */
export function normalizeProviderUsage(raw: unknown): NormalizedTokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, any>;
  const hasAny =
    u.promptTokens !== undefined ||
    u.prompt_tokens !== undefined ||
    u.input_tokens !== undefined ||
    u.promptTokenCount !== undefined ||
    u.completionTokens !== undefined ||
    u.completion_tokens !== undefined ||
    u.output_tokens !== undefined ||
    u.candidatesTokenCount !== undefined ||
    u.totalTokens !== undefined ||
    u.total_tokens !== undefined ||
    u.totalTokenCount !== undefined;
  if (!hasAny) return undefined;

  const promptTokens = Number(
    u.promptTokens ?? u.prompt_tokens ?? u.input_tokens ?? u.promptTokenCount ?? 0
  ) || 0;
  const completionTokens = Number(
    u.completionTokens ?? u.completion_tokens ?? u.output_tokens ?? u.candidatesTokenCount ?? 0
  ) || 0;
  const totalTokens = Number(
    u.totalTokens ?? u.total_tokens ?? u.totalTokenCount ?? (promptTokens + completionTokens)
  ) || (promptTokens + completionTokens);
  const cachedTokens = Number(
    u.cachedTokens ??
    u.cached_tokens ??
    u.cache_read_input_tokens ??
    u.cachedContentTokenCount ??
    u.prompt_tokens_details?.cached_tokens ??
    u.input_tokens_details?.cached_tokens ??
    0
  ) || 0;

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens,
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    cached_tokens: cachedTokens
  };
}

/**
 * Base Model Provider Interface
 */
export class BaseProvider implements ProviderLike {
  name: string;
  model: string;
  baseUrl?: string;

  constructor(options: ProviderConstructorOptions = {}) {
    this.name = options.name || 'base';
    this.model = options.model || 'default';
    this.baseUrl = options.baseUrl;
  }

  async chat(_params: ProviderChatOptions): Promise<ProviderChatResult> {
    throw new Error('Provider chat() method must be implemented by subclass');
  }

  async listModels(_options: Record<string, unknown> = {}): Promise<ModelInfo[]> {
    throw new Error(`listModels() is not implemented for provider '${this.name}'`);
  }

  async ListModels(options: Record<string, unknown> = {}): Promise<ModelInfo[]> {
    return this.listModels(options);
  }
}
