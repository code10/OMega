import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export interface MCPOAuthTokenRecord {
  serverId: string;
  resourceUrl: string;
  accessToken: string;
  tokenType?: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
  tokenEndpoint?: string;
  clientId?: string;
  clientSecret?: string;
  updatedAt: string;
}

interface CredentialStoreFile {
  version: 1;
  tokens: Record<string, MCPOAuthTokenRecord>;
}

/**
 * Resolve the external credentials directory outside the project workspace.
 * Defaults to ~/.omega/credentials (overrideable via OM_CREDENTIALS_DIR).
 */
export function resolveCredentialsDir(customDir?: string): string {
  if (customDir && customDir.trim()) return path.resolve(customDir);
  if (process.env.OM_CREDENTIALS_DIR && process.env.OM_CREDENTIALS_DIR.trim()) {
    return path.resolve(process.env.OM_CREDENTIALS_DIR);
  }
  return path.join(os.homedir(), '.omega', 'credentials');
}

/**
 * Normalize a remote MCP resource URL to origin + pathname (no trailing slash, query, or hash)
 * so tokens are strictly scoped to a specific server identity and resource endpoint.
 */
export function normalizeResourceUrl(resourceUrl: string): string {
  const raw = String(resourceUrl || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const cleanPath = u.pathname.replace(/\/+$/, '');
    return `${u.origin}${cleanPath}`;
  } catch {
    return raw.replace(/\/+$/, '');
  }
}

export function buildCredentialKey(serverId: string, resourceUrl: string): string {
  const safeServer = String(serverId || '').trim();
  const normalizedUrl = normalizeResourceUrl(resourceUrl);
  return `${safeServer}::${normalizedUrl}`;
}

function enforcePosixMode(targetPath: string, mode: number): void {
  if (process.platform === 'win32') return;
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // Non-fatal on filesystems without POSIX permission bits
  }
}

/**
 * External file-backed credential store for remote MCP OAuth 2.1 tokens.
 * Stored outside the workspace (~/.omega/credentials/mcp-tokens.json) with 0700/0600 permissions
 * and atomic temp-file rewrites.
 */
export class MCPCredentialStore {
  readonly dir: string;
  readonly filePath: string;

  constructor(credentialsDir?: string) {
    this.dir = resolveCredentialsDir(credentialsDir);
    this.filePath = path.join(this.dir, 'mcp-tokens.json');
  }

  private _ensureDir(): void {
    if (!fs.existsSync(this.dir)) {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    }
    enforcePosixMode(this.dir, 0o700);
  }

  private _readStore(): CredentialStoreFile {
    try {
      if (!fs.existsSync(this.filePath)) {
        return { version: 1, tokens: {} };
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.tokens && typeof parsed.tokens === 'object') {
        return { version: 1, tokens: parsed.tokens };
      }
    } catch {
      // Corrupt or unreadable store falls back safely to empty
    }
    return { version: 1, tokens: {} };
  }

  private _writeStore(data: CredentialStoreFile): void {
    this._ensureDir();
    const tmpName = `mcp-tokens.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const tmpPath = path.join(this.dir, tmpName);
    const serialized = JSON.stringify(data, null, 2) + '\n';
    fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    enforcePosixMode(tmpPath, 0o600);
    fs.renameSync(tmpPath, this.filePath);
    enforcePosixMode(this.filePath, 0o600);
  }

  get(serverId: string, resourceUrl: string): MCPOAuthTokenRecord | null {
    const store = this._readStore();
    const key = buildCredentialKey(serverId, resourceUrl);
    return store.tokens[key] || null;
  }

  set(record: Omit<MCPOAuthTokenRecord, 'updatedAt'> & { updatedAt?: string }): MCPOAuthTokenRecord {
    const normalizedUrl = normalizeResourceUrl(record.resourceUrl);
    const key = buildCredentialKey(record.serverId, normalizedUrl);
    const entry: MCPOAuthTokenRecord = {
      ...record,
      resourceUrl: normalizedUrl,
      tokenType: record.tokenType || 'Bearer',
      updatedAt: record.updatedAt || new Date().toISOString()
    };
    const store = this._readStore();
    store.tokens[key] = entry;
    this._writeStore(store);
    return entry;
  }

  delete(serverId: string, resourceUrl?: string): boolean {
    const store = this._readStore();
    let removed = false;
    if (resourceUrl) {
      const key = buildCredentialKey(serverId, resourceUrl);
      if (key in store.tokens) {
        delete store.tokens[key];
        removed = true;
      }
    } else {
      const prefix = `${String(serverId || '').trim()}::`;
      for (const k of Object.keys(store.tokens)) {
        if (k.startsWith(prefix)) {
          delete store.tokens[k];
          removed = true;
        }
      }
    }
    if (removed) {
      this._writeStore(store);
    }
    return removed;
  }

  list(): Array<Omit<MCPOAuthTokenRecord, 'accessToken' | 'refreshToken' | 'clientSecret'> & {
    hasAccessToken: boolean;
    hasRefreshToken: boolean;
    expired: boolean;
  }> {
    const store = this._readStore();
    return Object.values(store.tokens).map((rec) => ({
      serverId: rec.serverId,
      resourceUrl: rec.resourceUrl,
      tokenType: rec.tokenType,
      expiresAt: rec.expiresAt,
      scope: rec.scope,
      tokenEndpoint: rec.tokenEndpoint,
      clientId: rec.clientId,
      updatedAt: rec.updatedAt,
      hasAccessToken: Boolean(rec.accessToken),
      hasRefreshToken: Boolean(rec.refreshToken),
      expired: MCPCredentialStore.isExpired(rec)
    }));
  }

  static isExpired(record: Pick<MCPOAuthTokenRecord, 'expiresAt'> | null | undefined, skewMs = 60_000): boolean {
    if (!record || typeof record.expiresAt !== 'number') return false;
    return Date.now() + skewMs >= record.expiresAt;
  }
}
