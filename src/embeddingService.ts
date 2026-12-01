import { embedText, createHttpEmbedder, type HttpEmbedderOptions } from './vectorStore/embeddings.js';

export type AsyncTextEmbedder = (text: string) => Promise<number[]>;

export interface EmbeddingServiceOptions {
  /** Optional async embedding backend (e.g. HTTP endpoint or ONNX pipeline). */
  asyncEmbedder?: AsyncTextEmbedder;
  /** Optional HTTP embedder configuration (used when asyncEmbedder is not supplied). */
  httpConfig?: HttpEmbedderOptions;
  /** Maximum number of cached vectors in the shared LRU cache (default: 2048). */
  maxCacheEntries?: number;
  /** Optional batch concurrency limit for embedMany (default: 8). */
  maxBatchConcurrency?: number;
}

export interface EmbeddingServiceStats {
  hits: number;
  misses: number;
  inFlightDeduped: number;
  size: number;
  maxEntries: number;
  hasAsyncBackend: boolean;
}

/**
 * Unified, LRU-cached embedding service shared across OMMemory/VectorStore
 * and OMSystemOne so duplicate texts (prompts, tool schemas, memory chunks)
 * are never embedded twice and concurrent identical calls share one promise.
 */
export class EmbeddingService {
  private _asyncEmbedder: AsyncTextEmbedder | null;
  private _cache: Map<string, number[]>;
  private _inFlight: Map<string, Promise<number[]>>;
  private _maxEntries: number;
  private _maxBatchConcurrency: number;
  private _hits = 0;
  private _misses = 0;
  private _inFlightDeduped = 0;

  constructor(options: EmbeddingServiceOptions = {}) {
    this._asyncEmbedder = options.asyncEmbedder
      || (options.httpConfig?.url ? createHttpEmbedder(options.httpConfig) : null);
    this._cache = new Map();
    this._inFlight = new Map();
    this._maxEntries = Math.max(64, Number(options.maxCacheEntries ?? 2048));
    this._maxBatchConcurrency = Math.max(1, Number(options.maxBatchConcurrency ?? 8));
  }

  hasAsyncBackend(): boolean {
    return Boolean(this._asyncEmbedder);
  }

  setAsyncEmbedder(embedder: AsyncTextEmbedder | null): void {
    if (this._asyncEmbedder !== embedder) {
      this._asyncEmbedder = embedder;
      this._cache.clear();
    }
  }

  private _getCached(key: string): number[] | undefined {
    const vec = this._cache.get(key);
    if (!vec) return undefined;
    // Refresh LRU recency
    this._cache.delete(key);
    this._cache.set(key, vec);
    this._hits++;
    return vec;
  }

  private _setCached(key: string, vec: number[]): void {
    if (this._cache.has(key)) {
      this._cache.delete(key);
    } else if (this._cache.size >= this._maxEntries) {
      const oldestKey = this._cache.keys().next().value;
      if (oldestKey !== undefined) this._cache.delete(oldestKey);
    }
    this._cache.set(key, vec);
  }

  /**
   * Synchronous local LSH embedding (also cached when no async backend is active).
   */
  embedSync(text: string): number[] {
    const key = String(text ?? '');
    if (!this._asyncEmbedder) {
      const cached = this._getCached(key);
      if (cached) return cached;
      this._misses++;
      const vec = embedText(key);
      this._setCached(key, vec);
      return vec;
    }
    return embedText(key);
  }

  /**
   * Compute or retrieve a cached embedding vector for a single text.
   */
  async embed(text: string): Promise<number[]> {
    const key = String(text ?? '');
    const cached = this._getCached(key);
    if (cached) return cached;

    const existing = this._inFlight.get(key);
    if (existing) {
      this._inFlightDeduped++;
      return existing;
    }

    this._misses++;
    const promise = (async () => {
      try {
        const vec = this._asyncEmbedder
          ? await this._asyncEmbedder(key)
          : embedText(key);
        this._setCached(key, vec);
        return vec;
      } finally {
        this._inFlight.delete(key);
      }
    })();

    this._inFlight.set(key, promise);
    return promise;
  }

  /**
   * Embed multiple texts with cache reuse and bounded concurrency.
   */
  async embedMany(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const results: Array<number[] | undefined> = Array.from({ length: texts.length });
    const missIndices: number[] = [];

    for (let i = 0; i < texts.length; i++) {
      const key = String(texts[i] ?? '');
      const cached = this._getCached(key);
      if (cached) {
        results[i] = cached;
      } else {
        missIndices.push(i);
      }
    }

    if (missIndices.length > 0) {
      const concurrency = Math.min(this._maxBatchConcurrency, missIndices.length);
      let cursor = 0;
      const worker = async () => {
        while (cursor < missIndices.length) {
          const idx = missIndices[cursor++];
          results[idx] = await this.embed(texts[idx]);
        }
      };
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    }

    return results as number[][];
  }

  /**
   * Return an AsyncTextEmbedder adapter backed by this shared service.
   * Only returns a function if an async backend is configured (or when force=true),
   * preserving VectorStore's fast sync fallback when no async embedder is configured.
   */
  asAsyncEmbedder(force = false): AsyncTextEmbedder | undefined {
    if (!force && !this._asyncEmbedder) return undefined;
    return (text: string) => this.embed(text);
  }

  clearCache(): void {
    this._cache.clear();
  }

  getStats(): EmbeddingServiceStats {
    return {
      hits: this._hits,
      misses: this._misses,
      inFlightDeduped: this._inFlightDeduped,
      size: this._cache.size,
      maxEntries: this._maxEntries,
      hasAsyncBackend: this.hasAsyncBackend()
    };
  }
}
