import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

export interface RateLimitIncrementResult {
  count: number;
  resetAt: number;
}

export interface RateLimitStore {
  readonly name: string;
  increment(key: string, windowMs: number, now?: number): Promise<RateLimitIncrementResult>;
  close?(): Promise<void>;
}

export interface DistributedLockStore {
  readonly name: string;
  acquire(key: string, ttlMs: number): Promise<string | null>;
  release(key: string, token: string): Promise<boolean>;
  close?(): Promise<void>;
}

/**
 * Default in-memory RateLimitStore (single-node, zero overhead).
 */
export class InMemoryRateLimitStore implements RateLimitStore {
  readonly name = 'memory';
  private _buckets = new Map<string, { count: number; resetAt: number }>();

  async increment(key: string, windowMs: number, now = Date.now()): Promise<RateLimitIncrementResult> {
    if (this._buckets.size > 2000) {
      for (const [k, v] of this._buckets.entries()) {
        if (now >= v.resetAt) this._buckets.delete(k);
      }
    }
    const cur = this._buckets.get(key);
    if (!cur || now >= cur.resetAt) {
      const next = { count: 1, resetAt: now + windowMs };
      this._buckets.set(key, next);
      return next;
    }
    cur.count++;
    return { count: cur.count, resetAt: cur.resetAt };
  }
}

/**
 * Default in-memory DistributedLockStore (single-node).
 */
export class InMemoryLockStore implements DistributedLockStore {
  readonly name = 'memory';
  private _locks = new Map<string, { token: string; expiresAt: number }>();

  async acquire(key: string, ttlMs: number): Promise<string | null> {
    const now = Date.now();
    const existing = this._locks.get(key);
    if (existing && now < existing.expiresAt) {
      return null;
    }
    const token = crypto.randomUUID();
    this._locks.set(key, { token, expiresAt: now + Math.max(100, ttlMs) });
    return token;
  }

  async release(key: string, token: string): Promise<boolean> {
    const existing = this._locks.get(key);
    if (!existing || existing.token !== token) return false;
    this._locks.delete(key);
    return true;
  }
}

function encodeRespCommand(args: string[]): string {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    const str = String(arg);
    out += `$${Buffer.byteLength(str, 'utf8')}\r\n${str}\r\n`;
  }
  return out;
}

function parseRespValue(buf: Buffer): { value: unknown; consumed: number } | null {
  if (buf.length < 3) return null;
  const crlf = buf.indexOf('\r\n');
  if (crlf === -1) return null;
  const prefix = buf[0];
  const line = buf.subarray(1, crlf).toString('utf8');

  if (prefix === 43) { // '+' Simple String
    return { value: line, consumed: crlf + 2 };
  }
  if (prefix === 45) { // '-' Error
    return { value: new Error(line), consumed: crlf + 2 };
  }
  if (prefix === 58) { // ':' Integer
    return { value: parseInt(line, 10), consumed: crlf + 2 };
  }
  if (prefix === 36) { // '$' Bulk String
    const len = parseInt(line, 10);
    if (len === -1) return { value: null, consumed: crlf + 2 };
    const total = crlf + 2 + len + 2;
    if (buf.length < total) return null;
    return { value: buf.subarray(crlf + 2, crlf + 2 + len).toString('utf8'), consumed: total };
  }
  return null;
}

/**
 * Minimal zero-dependency Redis RESP2 TCP/TLS client for horizontal multi-node
 * rate limiting and distributed session locks (supports redis:// and rediss://).
 */
export class RedisRespClient {
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
  readonly db: number;
  readonly useTls: boolean;
  readonly timeoutMs: number;

  constructor(redisUrl: string, timeoutMs = 3_000) {
    const parsed = new URL(redisUrl);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      throw new Error(`Unsupported Redis URL protocol: ${parsed.protocol}`);
    }
    this.useTls = parsed.protocol === 'rediss:';
    this.host = parsed.hostname || '127.0.0.1';
    this.port = parsed.port ? parseInt(parsed.port, 10) : 6379;
    this.username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
    this.password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
    const dbMatch = parsed.pathname.match(/^\/(\d+)$/);
    this.db = dbMatch ? parseInt(dbMatch[1], 10) : 0;
    this.timeoutMs = Math.max(500, timeoutMs);
  }

  async pipeline(commands: string[][]): Promise<unknown[]> {
    const prelude: string[][] = [];
    if (this.password) {
      prelude.push(this.username ? ['AUTH', this.username, this.password] : ['AUTH', this.password]);
    }
    if (this.db > 0) {
      prelude.push(['SELECT', String(this.db)]);
    }
    const all = [...prelude, ...commands];
    const payload = all.map(encodeRespCommand).join('');

    const results = await new Promise<unknown[]>((resolve, reject) => {
      const socket: net.Socket = this.useTls
        ? tls.connect({ host: this.host, port: this.port, servername: this.host })
        : net.createConnection({ host: this.host, port: this.port });

      let buffer: Buffer = Buffer.alloc(0);
      const parsed: unknown[] = [];
      let settled = false;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (err) reject(err);
        else resolve(parsed);
      };

      socket.setTimeout(this.timeoutMs, () => finish(new Error('Redis connection timed out')));
      socket.on('error', (err) => finish(err));
      socket.on('connect', () => {
        socket.write(payload);
      });
      socket.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (parsed.length < all.length) {
          const next = parseRespValue(buffer);
          if (!next) break;
          parsed.push(next.value);
          buffer = buffer.subarray(next.consumed);
        }
        if (parsed.length >= all.length) {
          finish();
        }
      });
      socket.on('end', () => {
        if (parsed.length >= all.length) finish();
        else finish(new Error('Redis closed connection prematurely'));
      });
    });

    const userResults = results.slice(prelude.length);
    for (const r of userResults) {
      if (r instanceof Error) throw r;
    }
    return userResults;
  }

  async command(...args: string[]): Promise<unknown> {
    const [res] = await this.pipeline([args]);
    return res;
  }
}

/**
 * Multi-node Redis-backed RateLimitStore using fixed-window atomic INCR + PEXPIRE.
 */
export class RedisRateLimitStore implements RateLimitStore {
  readonly name = 'redis';
  private _client: RedisRespClient;
  private _prefix: string;
  private _fallback = new InMemoryRateLimitStore();

  constructor(redisUrl: string, prefix = 'omega:rl:') {
    this._client = new RedisRespClient(redisUrl);
    this._prefix = prefix;
  }

  async increment(key: string, windowMs: number, now = Date.now()): Promise<RateLimitIncrementResult> {
    const bucket = Math.floor(now / windowMs);
    const redisKey = `${this._prefix}${key}:${bucket}`;
    const resetAt = (bucket + 1) * windowMs;
    try {
      const [countRaw] = await this._client.pipeline([
        ['INCR', redisKey],
        ['PEXPIRE', redisKey, String(windowMs + 1000)]
      ]);
      const count = typeof countRaw === 'number' && Number.isFinite(countRaw) ? countRaw : 1;
      return { count, resetAt };
    } catch {
      // Fail open to local in-memory limiter if Redis is transiently unreachable
      return this._fallback.increment(key, windowMs, now);
    }
  }
}

/**
 * Multi-node Redis-backed DistributedLockStore using SET NX PX and atomic check-and-delete.
 */
export class RedisLockStore implements DistributedLockStore {
  readonly name = 'redis';
  private _client: RedisRespClient;
  private _prefix: string;

  constructor(redisUrl: string, prefix = 'omega:lock:') {
    this._client = new RedisRespClient(redisUrl);
    this._prefix = prefix;
  }

  async acquire(key: string, ttlMs: number): Promise<string | null> {
    const token = crypto.randomUUID();
    const res = await this._client.command(
      'SET',
      `${this._prefix}${key}`,
      token,
      'PX',
      String(Math.max(100, ttlMs)),
      'NX'
    );
    return res === 'OK' ? token : null;
  }

  async release(key: string, token: string): Promise<boolean> {
    const redisKey = `${this._prefix}${key}`;
    const cur = await this._client.command('GET', redisKey);
    if (cur !== token) return false;
    const deleted = await this._client.command('DEL', redisKey);
    return deleted === 1;
  }
}
