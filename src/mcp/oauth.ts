import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fetchWithTimeout } from '../utils/http.js';
import {
  MCPCredentialStore,
  normalizeResourceUrl,
  type MCPOAuthTokenRecord
} from './credentials.js';

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
}

export interface OAuthServerMetadata {
  resourceMetadataUrl: string;
  resource: string;
  authorizationServers: string[];
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
  codeChallengeMethodsSupported?: string[];
}

export interface InteractiveOAuthOptions {
  serverId: string;
  resourceUrl: string;
  discoveryUrl?: string;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  timeoutMs?: number;
  credentialStore?: MCPCredentialStore;
  openBrowser?: boolean;
  onAuthUrl?: (url: string) => void | Promise<void>;
  clientName?: string;
}

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Generate an OAuth 2.1 PKCE verifier + S256 challenge pair (RFC 7636).
 */
export function generatePkcePair(): PkcePair {
  const codeVerifier = toBase64Url(crypto.randomBytes(32));
  const codeChallenge = toBase64Url(crypto.createHash('sha256').update(codeVerifier).digest());
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256'
  };
}

export function generateOAuthState(): string {
  return toBase64Url(crypto.randomBytes(24));
}

export function verifyOAuthState(expected: string, actual: string): boolean {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(actual || ''), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Discover OAuth 2.1 Protected Resource Metadata (RFC 9728) and Authorization Server Metadata (RFC 8414).
 */
export async function discoverOAuthServerMetadata(
  resourceUrl: string,
  options: { discoveryUrl?: string; timeoutMs?: number } = {}
): Promise<OAuthServerMetadata | null> {
  const normalizedResource = normalizeResourceUrl(resourceUrl);
  if (!normalizedResource) return null;
  const timeoutMs = options.timeoutMs || 8000;

  try {
    const origin = new URL(normalizedResource).origin;
    const resourceMetadataUrl = options.discoveryUrl || `${origin}/.well-known/oauth-protected-resource`;
    let authorizationServers: string[] = [];
    let resource = normalizedResource;
    let scopesSupported: string[] | undefined;

    const prRes = await fetchWithTimeout(resourceMetadataUrl, { method: 'GET' }, timeoutMs).catch(() => null);
    if (prRes?.ok) {
      const prMeta: any = await prRes.json().catch(() => null);
      if (Array.isArray(prMeta?.authorization_servers)) {
        authorizationServers = prMeta.authorization_servers.map((s: unknown) => String(s));
      }
      if (typeof prMeta?.resource === 'string' && prMeta.resource) {
        resource = normalizeResourceUrl(prMeta.resource);
      }
      if (Array.isArray(prMeta?.scopes_supported)) {
        scopesSupported = prMeta.scopes_supported.map((s: unknown) => String(s));
      }
    }

    const asBase = (authorizationServers[0] || origin).replace(/\/+$/, '');
    const candidateUrls = [
      `${asBase}/.well-known/oauth-authorization-server`,
      `${asBase}/.well-known/openid-configuration`
    ];

    let authorizationEndpoint: string | undefined;
    let tokenEndpoint: string | undefined;
    let registrationEndpoint: string | undefined;
    let codeChallengeMethodsSupported: string[] | undefined;

    for (const candidate of candidateUrls) {
      const asRes = await fetchWithTimeout(candidate, { method: 'GET' }, timeoutMs).catch(() => null);
      if (!asRes?.ok) continue;
      const asMeta: any = await asRes.json().catch(() => null);
      if (asMeta && (asMeta.authorization_endpoint || asMeta.token_endpoint)) {
        authorizationEndpoint = asMeta.authorization_endpoint;
        tokenEndpoint = asMeta.token_endpoint;
        registrationEndpoint = asMeta.registration_endpoint;
        if (Array.isArray(asMeta.scopes_supported) && !scopesSupported) {
          scopesSupported = asMeta.scopes_supported.map((s: unknown) => String(s));
        }
        if (Array.isArray(asMeta.code_challenge_methods_supported)) {
          codeChallengeMethodsSupported = asMeta.code_challenge_methods_supported.map((s: unknown) => String(s));
        }
        break;
      }
    }

    if (!authorizationEndpoint && !tokenEndpoint && authorizationServers.length === 0) {
      return null;
    }

    return {
      resourceMetadataUrl,
      resource,
      authorizationServers,
      authorizationEndpoint,
      tokenEndpoint,
      registrationEndpoint,
      scopesSupported,
      codeChallengeMethodsSupported
    };
  } catch {
    return null;
  }
}

/**
 * RFC 7591 Dynamic Client Registration for public PKCE MCP clients.
 */
export async function registerDynamicClient(
  registrationEndpoint: string,
  params: { redirectUri: string; clientName?: string; scope?: string; timeoutMs?: number }
): Promise<{ clientId: string; clientSecret?: string }> {
  const res = await fetchWithTimeout(
    registrationEndpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_name: params.clientName || 'OMega MCP Client',
        redirect_uris: [params.redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        ...(params.scope ? { scope: params.scope } : {})
      })
    },
    params.timeoutMs || 10000
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`OAuth dynamic client registration failed (${res.status}): ${errText.slice(0, 300)}`);
  }
  const data: any = await res.json();
  if (!data?.client_id) {
    throw new Error('OAuth dynamic client registration response missing client_id');
  }
  return {
    clientId: String(data.client_id),
    ...(data.client_secret ? { clientSecret: String(data.client_secret) } : {})
  };
}

export function buildAuthorizationUrl(params: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scope?: string;
  resource?: string;
}): string {
  const url = new URL(params.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', params.state);
  if (params.scope) url.searchParams.set('scope', params.scope);
  if (params.resource) url.searchParams.set('resource', params.resource);
  return url.toString();
}

function parseTokenResponse(
  raw: any,
  meta: {
    serverId: string;
    resourceUrl: string;
    tokenEndpoint: string;
    clientId?: string;
    clientSecret?: string;
    previousRefreshToken?: string;
  }
): MCPOAuthTokenRecord {
  if (!raw || typeof raw.access_token !== 'string' || !raw.access_token) {
    throw new Error('OAuth token endpoint response missing access_token');
  }
  const expiresInSec = Number(raw.expires_in);
  const expiresAt = Number.isFinite(expiresInSec) && expiresInSec > 0
    ? Date.now() + expiresInSec * 1000
    : undefined;
  return {
    serverId: meta.serverId,
    resourceUrl: normalizeResourceUrl(meta.resourceUrl),
    accessToken: raw.access_token,
    tokenType: typeof raw.token_type === 'string' && raw.token_type ? raw.token_type : 'Bearer',
    refreshToken: typeof raw.refresh_token === 'string' && raw.refresh_token
      ? raw.refresh_token
      : meta.previousRefreshToken,
    expiresAt,
    scope: typeof raw.scope === 'string' ? raw.scope : undefined,
    tokenEndpoint: meta.tokenEndpoint,
    clientId: meta.clientId,
    clientSecret: meta.clientSecret,
    updatedAt: new Date().toISOString()
  };
}

export async function exchangeAuthorizationCode(params: {
  serverId: string;
  resourceUrl: string;
  tokenEndpoint: string;
  code: string;
  redirectUri: string;
  clientId: string;
  clientSecret?: string;
  codeVerifier: string;
  resource?: string;
  timeoutMs?: number;
}): Promise<MCPOAuthTokenRecord> {
  const form = new URLSearchParams();
  form.set('grant_type', 'authorization_code');
  form.set('code', params.code);
  form.set('redirect_uri', params.redirectUri);
  form.set('client_id', params.clientId);
  form.set('code_verifier', params.codeVerifier);
  if (params.clientSecret) form.set('client_secret', params.clientSecret);
  if (params.resource) form.set('resource', params.resource);

  const res = await fetchWithTimeout(
    params.tokenEndpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString()
    },
    params.timeoutMs || 15000
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`OAuth token exchange failed (${res.status}): ${errText.slice(0, 300)}`);
  }
  const data = await res.json();
  return parseTokenResponse(data, {
    serverId: params.serverId,
    resourceUrl: params.resourceUrl,
    tokenEndpoint: params.tokenEndpoint,
    clientId: params.clientId,
    clientSecret: params.clientSecret
  });
}

export async function refreshOAuthToken(
  record: MCPOAuthTokenRecord,
  options: { timeoutMs?: number; credentialStore?: MCPCredentialStore } = {}
): Promise<MCPOAuthTokenRecord> {
  if (!record.refreshToken || !record.tokenEndpoint) {
    throw new Error(`Cannot refresh OAuth token for MCP server '${record.serverId}': missing refresh_token or token_endpoint`);
  }
  const form = new URLSearchParams();
  form.set('grant_type', 'refresh_token');
  form.set('refresh_token', record.refreshToken);
  if (record.clientId) form.set('client_id', record.clientId);
  if (record.clientSecret) form.set('client_secret', record.clientSecret);
  if (record.resourceUrl) form.set('resource', record.resourceUrl);

  const res = await fetchWithTimeout(
    record.tokenEndpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString()
    },
    options.timeoutMs || 15000
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`OAuth token refresh failed (${res.status}): ${errText.slice(0, 300)}`);
  }
  const data = await res.json();
  const updated = parseTokenResponse(data, {
    serverId: record.serverId,
    resourceUrl: record.resourceUrl,
    tokenEndpoint: record.tokenEndpoint,
    clientId: record.clientId,
    clientSecret: record.clientSecret,
    previousRefreshToken: record.refreshToken
  });
  if (options.credentialStore) {
    options.credentialStore.set(updated);
  }
  return updated;
}

export async function startLoopbackCallbackServer(options: {
  expectedState: string;
  timeoutMs?: number;
  host?: string;
}): Promise<{
  redirectUri: string;
  waitForCode: () => Promise<string>;
  close: () => Promise<void>;
}> {
  const host = options.host || '127.0.0.1';
  const timeoutMs = options.timeoutMs || 180_000;

  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  let settled = false;

  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = (c) => {
      if (settled) return;
      settled = true;
      resolve(c);
    };
    rejectCode = (e) => {
      if (settled) return;
      settled = true;
      reject(e);
    };
  });

  const server = http.createServer((req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${host}`);
      if (reqUrl.pathname !== '/callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const error = reqUrl.searchParams.get('error');
      if (error) {
        const desc = reqUrl.searchParams.get('error_description') || error;
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h2>OMega MCP Authentication Failed</h2><p>You can close this tab.</p></body></html>');
        rejectCode(new Error(`OAuth authorization denied: ${desc}`));
        return;
      }
      const state = reqUrl.searchParams.get('state') || '';
      const code = reqUrl.searchParams.get('code') || '';
      if (!verifyOAuthState(options.expectedState, state)) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h2>Invalid OAuth State</h2><p>CSRF state mismatch. Please retry.</p></body></html>');
        rejectCode(new Error('OAuth callback state mismatch (possible CSRF)'));
        return;
      }
      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h2>Missing Authorization Code</h2></body></html>');
        rejectCode(new Error('OAuth callback missing authorization code'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><h2>OMega MCP Authenticated</h2><p>Token stored securely in ~/.omega/credentials/. You can close this tab.</p></body></html>');
      resolveCode(code);
    } catch (err: any) {
      rejectCode(err instanceof Error ? err : new Error(String(err)));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve());
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const redirectUri = `http://${host}:${port}/callback`;

  const timer = setTimeout(() => {
    rejectCode(new Error(`OAuth callback timed out after ${Math.round(timeoutMs / 1000)}s`));
  }, timeoutMs);
  timer.unref?.();

  const close = () => new Promise<void>((resolve) => {
    clearTimeout(timer);
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });

  return {
    redirectUri,
    waitForCode: async () => {
      try {
        return await codePromise;
      } finally {
        await close();
      }
    },
    close
  };
}

function tryOpenBrowserUrl(url: string): void {
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // Non-fatal: user can open the printed URL manually
  }
}

/**
 * End-to-end interactive OAuth 2.1 PKCE login for a remote Streamable HTTP MCP server.
 */
export async function runInteractiveMcpOAuthFlow(options: InteractiveOAuthOptions): Promise<MCPOAuthTokenRecord> {
  const store = options.credentialStore || new MCPCredentialStore();
  const meta = await discoverOAuthServerMetadata(options.resourceUrl, {
    discoveryUrl: options.discoveryUrl,
    timeoutMs: options.timeoutMs
  });
  if (!meta?.authorizationEndpoint || !meta?.tokenEndpoint) {
    throw new Error(
      `Could not discover OAuth 2.1 authorization/token endpoints for '${options.serverId}' (${options.resourceUrl})`
    );
  }

  const pkce = generatePkcePair();
  const state = generateOAuthState();
  const loopback = await startLoopbackCallbackServer({
    expectedState: state,
    timeoutMs: options.timeoutMs || 180_000
  });

  try {
    let clientId = options.clientId;
    let clientSecret = options.clientSecret;
    const scopeStr = options.scopes?.length
      ? options.scopes.join(' ')
      : undefined;

    if (!clientId) {
      if (!meta.registrationEndpoint) {
        throw new Error(
          `MCP server '${options.serverId}' does not advertise dynamic client registration; set oauth.clientId in config.`
        );
      }
      const reg = await registerDynamicClient(meta.registrationEndpoint, {
        redirectUri: loopback.redirectUri,
        clientName: options.clientName || 'OMega MCP Client',
        scope: scopeStr
      });
      clientId = reg.clientId;
      clientSecret = reg.clientSecret;
    }

    const authUrl = buildAuthorizationUrl({
      authorizationEndpoint: meta.authorizationEndpoint,
      clientId,
      redirectUri: loopback.redirectUri,
      codeChallenge: pkce.codeChallenge,
      state,
      scope: scopeStr,
      resource: meta.resource
    });

    if (typeof options.onAuthUrl === 'function') {
      await options.onAuthUrl(authUrl);
    }
    if (options.openBrowser !== false) {
      tryOpenBrowserUrl(authUrl);
    }

    const code = await loopback.waitForCode();
    const record = await exchangeAuthorizationCode({
      serverId: options.serverId,
      resourceUrl: meta.resource,
      tokenEndpoint: meta.tokenEndpoint,
      code,
      redirectUri: loopback.redirectUri,
      clientId,
      clientSecret,
      codeVerifier: pkce.codeVerifier,
      resource: meta.resource
    });

    return store.set(record);
  } catch (err) {
    await loopback.close();
    throw err;
  }
}
