import crypto from 'node:crypto';
import type http from 'node:http';

export type UserRole = 'admin' | 'operator' | 'viewer';

export interface AuthenticatedUser {
  id: string;
  role: UserRole;
}

const ROLE_RANK: Record<UserRole, number> = {
  viewer: 1,
  operator: 2,
  admin: 3
};

export function hasRole(actual: UserRole, required: UserRole): boolean {
  return (ROLE_RANK[actual] || 0) >= (ROLE_RANK[required] || 0);
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Lightweight in-memory fixed-window rate limiter for Gateway /api/* and /v1/* endpoints.
 */
export class FixedWindowRateLimiter {
  private _buckets = new Map<string, { count: number; resetAt: number }>();
  readonly maxRequests: number;
  readonly windowMs: number;

  constructor(maxRequests = 240, windowMs = 60_000) {
    this.maxRequests = Math.max(1, maxRequests);
    this.windowMs = Math.max(1000, windowMs);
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
}

export function resolveClientIp(req: http.IncomingMessage): string {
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

export function authenticateLocalRequest(
  req: http.IncomingMessage,
  url: URL,
  localAuthToken = ''
): AuthenticatedUser | null {
  const provided = extractBearerToken(req, url);
  if (!provided || !localAuthToken) return null;
  return timingSafeEqualStr(provided, localAuthToken) ? { id: 'local', role: 'admin' } : null;
}

/**
 * Determine the minimum role required for an API endpoint.
 */
export function getRequiredRole(pathname: string, method = 'GET'): UserRole {
  const m = method.toUpperCase();

  if (
    pathname === '/api/system-prompt' ||
    pathname === '/api/permissions' ||
    pathname === '/api/providers/keys' ||
    pathname === '/api/git/diff' ||
    pathname === '/api/git/worktree/diff' ||
    pathname === '/api/skills/create' ||
    pathname.startsWith('/api/snapshots') ||
    pathname === '/api/clear' ||
    pathname === '/api/sessions/reset-counter'
  ) {
    return 'admin';
  }

  if (m === 'DELETE') {
    return 'admin';
  }

  if (m === 'POST' || m === 'PATCH' || m === 'PUT') {
    return 'operator';
  }

  return 'viewer';
}
