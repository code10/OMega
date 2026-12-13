import crypto from 'node:crypto';
import type http from 'node:http';
import type { RateLimitStore } from './distributedState.js';

export type UserRole = 'admin' | 'operator' | 'viewer';

export interface AuthenticatedUser {
  id: string;
  role: UserRole;
}

export interface MultiUserEntry {
  id: string;
  role: UserRole;
  token?: string;
  tokenHash?: string;
}

export interface JwkKey extends Record<string, unknown> {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
}

export interface JwksDocument {
  keys: JwkKey[];
}

export interface GatewayAuthConfig {
  mode?: 'local' | 'multiuser';
  jwtSecret?: string;
  jwksUri?: string;
  jwks?: JwksDocument;
  jwksCacheTtlMs?: number;
  jwtIssuer?: string;
  jwtAudience?: string;
  roleClaim?: string;
  users?: MultiUserEntry[];
  tenantIdleTtlMs?: number;
  tenantsRootDir?: string;
}

const ROLE_RANK: Record<UserRole, number> = {
  viewer: 1,
  operator: 2,
  admin: 3
};

export function hasRole(actual: UserRole, required: UserRole): boolean {
  return (ROLE_RANK[actual] || 0) >= (ROLE_RANK[required] || 0);
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8');
}

const DEFAULT_JWT_TTL_SECONDS = 12 * 3600;

export function signJwtHs256(
  payload: { sub: string; role: UserRole; exp?: number; iat?: number; nbf?: number },
  secret: string
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    iat: typeof payload.iat === 'number' ? payload.iat : nowSec,
    exp: typeof payload.exp === 'number' ? payload.exp : nowSec + DEFAULT_JWT_TTL_SECONDS
  };
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify(fullPayload));
  const signingInput = `${header}.${body}`;
  const sig = crypto.createHmac('sha256', secret).update(signingInput).digest('base64url');
  return `${signingInput}.${sig}`;
}

export function verifyJwtHs256(token: string, secret: string): AuthenticatedUser | null {
  if (!secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, bodyB64, sigB64] = parts;
  const signingInput = `${headerB64}.${bodyB64}`;
  const expectedSig = crypto.createHmac('sha256', secret).update(signingInput).digest('base64url');
  if (!timingSafeEqualStr(sigB64, expectedSig)) return null;

  try {
    const header = JSON.parse(base64UrlDecode(headerB64));
    if (header?.alg !== 'HS256') return null;
    const payload = JSON.parse(base64UrlDecode(bodyB64));
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload?.exp === 'number' && nowSec >= payload.exp) {
      return null;
    }
    if (typeof payload?.nbf === 'number' && nowSec < payload.nbf) {
      return null;
    }
    const id = String(payload?.sub || payload?.id || '').trim();
    const role: UserRole =
      payload?.role === 'admin' || payload?.role === 'operator' || payload?.role === 'viewer'
        ? payload.role
        : 'viewer';
    if (!id) return null;
    return { id, role };
  } catch {
    return null;
  }
}

/**
 * Lightweight fixed-window rate limiter for Gateway /api/* endpoints.
 * Uses in-memory buckets by default, or an optional distributed RateLimitStore (e.g. Redis).
 */
export class FixedWindowRateLimiter {
  private _buckets = new Map<string, { count: number; resetAt: number }>();
  readonly maxRequests: number;
  readonly windowMs: number;
  readonly store: RateLimitStore | null;

  constructor(maxRequests = 240, windowMs = 60_000, store?: RateLimitStore | null) {
    this.maxRequests = Math.max(1, maxRequests);
    this.windowMs = Math.max(1000, windowMs);
    this.store = store || null;
  }

  check(key: string, now = Date.now()): { allowed: boolean; remaining: number; retryAfterSec: number } {
    if (this._buckets.size > 2000) {
      for (const [k, v] of this._buckets.entries()) {
        if (now >= v.resetAt) this._buckets.delete(k);
      }
    }
    const cur = this._buckets.get(key);
    if (!cur || now >= cur.resetAt) {
      this._buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      return { allowed: true, remaining: this.maxRequests - 1, retryAfterSec: 0 };
    }
    if (cur.count >= this.maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((cur.resetAt - now) / 1000))
      };
    }
    cur.count++;
    return { allowed: true, remaining: this.maxRequests - cur.count, retryAfterSec: 0 };
  }

  async checkAsync(key: string, now = Date.now()): Promise<{ allowed: boolean; remaining: number; retryAfterSec: number }> {
    if (!this.store) {
      return this.check(key, now);
    }
    const { count, resetAt } = await this.store.increment(key, this.windowMs, now);
    if (count > this.maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((resetAt - now) / 1000))
      };
    }
    return { allowed: true, remaining: Math.max(0, this.maxRequests - count), retryAfterSec: 0 };
  }
}

const ASYMMETRIC_ALG_MAP: Record<string, { digest: string; dsaEncoding?: 'ieee-p1363' }> = {
  RS256: { digest: 'RSA-SHA256' },
  RS384: { digest: 'RSA-SHA384' },
  RS512: { digest: 'RSA-SHA512' },
  ES256: { digest: 'SHA256', dsaEncoding: 'ieee-p1363' }
};

function extractRoleFromPayload(payload: Record<string, unknown>, roleClaim = 'role'): UserRole {
  const direct = payload[roleClaim];
  if (direct === 'admin' || direct === 'operator' || direct === 'viewer') {
    return direct;
  }
  const listCandidates = [payload[roleClaim], payload.roles, payload.groups];
  for (const candidate of listCandidates) {
    if (!Array.isArray(candidate)) continue;
    const lower = candidate.map((v) => String(v || '').toLowerCase());
    if (lower.includes('admin') || lower.includes('omega-admin')) return 'admin';
    if (lower.includes('operator') || lower.includes('omega-operator')) return 'operator';
    if (lower.includes('viewer') || lower.includes('omega-viewer')) return 'viewer';
  }
  return 'viewer';
}

function audienceMatches(audClaim: unknown, expectedAud?: string): boolean {
  if (!expectedAud) return true;
  if (typeof audClaim === 'string') return audClaim === expectedAud;
  if (Array.isArray(audClaim)) return audClaim.includes(expectedAud);
  return false;
}

/**
 * Verify an RS256/RS384/RS512/ES256 JWT against a JWKS key set using Node's built-in crypto.
 */
export function verifyJwtAsymmetric(
  token: string,
  jwks: JwksDocument,
  options: { issuer?: string; audience?: string; roleClaim?: string } = {}
): AuthenticatedUser | null {
  if (!token || !jwks || !Array.isArray(jwks.keys) || jwks.keys.length === 0) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, bodyB64, sigB64] = parts;

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(base64UrlDecode(headerB64));
    payload = JSON.parse(base64UrlDecode(bodyB64));
  } catch {
    return null;
  }

  const alg = String(header?.alg || '');
  const algSpec = ASYMMETRIC_ALG_MAP[alg];
  if (!algSpec) return null;

  const kid = typeof header?.kid === 'string' ? header.kid : undefined;
  const candidates = kid
    ? jwks.keys.filter((k) => k.kid === kid)
    : jwks.keys.filter((k) => !k.alg || k.alg === alg);
  if (candidates.length === 0) return null;

  const signingInput = Buffer.from(`${headerB64}.${bodyB64}`, 'utf8');
  const signature = Buffer.from(sigB64, 'base64url');

  let verified = false;
  for (const jwk of candidates) {
    try {
      const pubKey = crypto.createPublicKey({ key: jwk as unknown as crypto.JsonWebKeyInput['key'], format: 'jwk' });
      const ok = algSpec.dsaEncoding
        ? crypto.verify(algSpec.digest, signingInput, { key: pubKey, dsaEncoding: algSpec.dsaEncoding }, signature)
        : crypto.verify(algSpec.digest, signingInput, pubKey, signature);
      if (ok) {
        verified = true;
        break;
      }
    } catch {
      // Try next candidate key
    }
  }
  if (!verified) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === 'number' && nowSec >= payload.exp) return null;
  if (typeof payload.nbf === 'number' && nowSec < payload.nbf) return null;
  if (options.issuer && payload.iss !== options.issuer) return null;
  if (!audienceMatches(payload.aud, options.audience)) return null;

  const id = String(payload.sub || payload.id || '').trim();
  if (!id) return null;
  const role = extractRoleFromPayload(payload, options.roleClaim || 'role');
  return { id, role };
}

/**
 * Lightweight TTL cache for remote OIDC JWKS endpoints with automatic key-rotation refresh.
 */
export class JwksKeyCache {
  readonly uri: string;
  readonly ttlMs: number;
  private _cached: JwksDocument | null = null;
  private _expiresAt = 0;
  private _lastRefreshAt = 0;
  private _inFlight: Promise<JwksDocument | null> | null = null;

  constructor(uri: string, ttlMs = 300_000) {
    this.uri = uri;
    this.ttlMs = Math.max(5_000, ttlMs);
  }

  async getKeys(forceRefresh = false): Promise<JwksDocument | null> {
    const now = Date.now();
    if (!forceRefresh && this._cached && now < this._expiresAt) {
      return this._cached;
    }
    if (forceRefresh && now - this._lastRefreshAt < 10_000 && this._cached) {
      return this._cached;
    }
    if (this._inFlight) return this._inFlight;

    this._inFlight = (async () => {
      try {
        const res = await fetch(this.uri, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(5_000)
        });
        if (!res.ok) return this._cached;
        const doc = (await res.json()) as JwksDocument;
        if (doc && Array.isArray(doc.keys)) {
          this._cached = doc;
          this._lastRefreshAt = Date.now();
          this._expiresAt = this._lastRefreshAt + this.ttlMs;
        }
        return this._cached;
      } catch {
        return this._cached;
      } finally {
        this._inFlight = null;
      }
    })();

    return this._inFlight;
  }
}

/**
 * Resolve client IP safely, honoring X-Forwarded-For only when trustProxy is explicitly enabled.
 */
export function resolveClientIp(req: http.IncomingMessage, trustProxy = false): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const raw = Array.isArray(xff) ? xff[0] : xff;
    if (typeof raw === 'string' && raw.trim()) {
      const first = raw.split(',')[0]?.trim();
      if (first) return first;
    }
  }
  return req.socket?.remoteAddress || 'unknown';
}

export function extractBearerToken(req: http.IncomingMessage, url: URL): string {
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  // Browser EventSource cannot send custom headers, so allow ?token= strictly on /api/events
  if (url.pathname === '/api/events') {
    return String(url.searchParams.get('token') || '').trim();
  }
  return '';
}

export function authenticateRequest(
  req: http.IncomingMessage,
  url: URL,
  authConfig: GatewayAuthConfig = {},
  localAuthToken = ''
): AuthenticatedUser | null {
  const provided = extractBearerToken(req, url);
  if (!provided) return null;

  const mode = authConfig.mode || 'local';
  if (mode !== 'multiuser') {
    return timingSafeEqualStr(provided, localAuthToken) ? { id: 'local', role: 'admin' } : null;
  }

  // 1. Check configured static user tokens / tokenHashes
  const users = Array.isArray(authConfig.users) ? authConfig.users : [];
  const providedHash = hashToken(provided);
  for (const u of users) {
    if (!u?.id) continue;
    const role: UserRole =
      u.role === 'admin' || u.role === 'operator' || u.role === 'viewer' ? u.role : 'viewer';
    if (u.token && timingSafeEqualStr(provided, u.token)) {
      return { id: String(u.id), role };
    }
    if (u.tokenHash && timingSafeEqualStr(providedHash, u.tokenHash.toLowerCase())) {
      return { id: String(u.id), role };
    }
  }

  // 2. Check HS256 JWT if jwtSecret is configured
  const secret = authConfig.jwtSecret || process.env.OM_JWT_SECRET || '';
  if (secret) {
    const jwtUser = verifyJwtHs256(provided, secret);
    if (jwtUser) return jwtUser;
  }

  // 3. Check static JWKS synchronously if provided inline
  if (authConfig.jwks) {
    const jwksUser = verifyJwtAsymmetric(provided, authConfig.jwks, {
      issuer: authConfig.jwtIssuer || process.env.OM_JWT_ISSUER || undefined,
      audience: authConfig.jwtAudience || process.env.OM_JWT_AUDIENCE || undefined,
      roleClaim: authConfig.roleClaim
    });
    if (jwksUser) return jwksUser;
  }

  return null;
}

/**
 * Async authenticator supporting static tokens, HS256 JWTs, inline JWKS, and remote OIDC JWKS URIs.
 */
export async function authenticateRequestAsync(
  req: http.IncomingMessage,
  url: URL,
  authConfig: GatewayAuthConfig = {},
  localAuthToken = '',
  jwksCache?: JwksKeyCache | null
): Promise<AuthenticatedUser | null> {
  const syncUser = authenticateRequest(req, url, authConfig, localAuthToken);
  if (syncUser) return syncUser;

  if ((authConfig.mode || 'local') !== 'multiuser') return null;
  const provided = extractBearerToken(req, url);
  if (!provided) return null;

  const jwksUri = authConfig.jwksUri || process.env.OM_JWKS_URI || '';
  if (!jwksUri && !jwksCache) return null;

  const cache = jwksCache || new JwksKeyCache(jwksUri, authConfig.jwksCacheTtlMs);
  const verifyOpts = {
    issuer: authConfig.jwtIssuer || process.env.OM_JWT_ISSUER || undefined,
    audience: authConfig.jwtAudience || process.env.OM_JWT_AUDIENCE || undefined,
    roleClaim: authConfig.roleClaim
  };

  const doc = await cache.getKeys(false);
  if (doc) {
    const user = verifyJwtAsymmetric(provided, doc, verifyOpts);
    if (user) return user;
  }

  // Retry once with forced refresh in case IdP rotated signing keys
  const refreshed = await cache.getKeys(true);
  if (refreshed && refreshed !== doc) {
    return verifyJwtAsymmetric(provided, refreshed, verifyOpts);
  }
  return null;
}

/**
 * Determine the minimum RBAC role required for an API endpoint.
 */
export function getRequiredRole(pathname: string, method = 'GET'): UserRole {
  const m = method.toUpperCase();

  // Admin-only routes: system prompt, permissions, provider keys, git diffs, webhooks, skill creation, daemon, training, destructive resets
  if (
    pathname.startsWith('/api/admin/') ||
    pathname === '/api/system-prompt' ||
    pathname === '/api/permissions' ||
    pathname === '/api/providers/keys' ||
    pathname === '/api/git/diff' ||
    pathname === '/api/git/worktree/diff' ||
    pathname.startsWith('/api/webhooks/') ||
    pathname === '/api/skills/create' ||
    pathname.startsWith('/api/daemon') ||
    pathname.startsWith('/api/training') ||
    pathname.startsWith('/api/snapshots') ||
    pathname === '/api/clear' ||
    pathname === '/api/sessions/reset-counter'
  ) {
    return 'admin';
  }

  if (m === 'DELETE') {
    return 'admin';
  }

  // Operator routes: running chats, agents, memory mutations, approvals
  if (m === 'POST' || m === 'PATCH' || m === 'PUT') {
    return 'operator';
  }

  // Viewer routes: read-only GET endpoints
  return 'viewer';
}
