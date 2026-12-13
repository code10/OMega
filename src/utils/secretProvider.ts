import fs from 'node:fs';
import path from 'node:path';

export interface SecretProvider {
  readonly name: string;
  getSecret(key: string): Promise<string | undefined>;
  getAll?(keys?: string[]): Promise<Record<string, string>>;
}

/**
 * Reads secrets from process.env.
 */
export class EnvSecretProvider implements SecretProvider {
  readonly name = 'env';

  async getSecret(key: string): Promise<string | undefined> {
    const val = process.env[key];
    return typeof val === 'string' && val.length > 0 ? val : undefined;
  }

  async getAll(keys?: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const list = keys && keys.length > 0 ? keys : Object.keys(process.env);
    for (const k of list) {
      const val = process.env[k];
      if (typeof val === 'string' && val.length > 0) out[k] = val;
    }
    return out;
  }
}

/**
 * Reads secrets from mounted files (Kubernetes Secrets, Docker /run/secrets, Vault Agent tmpfs).
 * Always reads fresh from disk so rotated secret mounts take effect without restarts.
 */
export class DirSecretProvider implements SecretProvider {
  readonly name = 'dir';
  readonly dirPath: string;

  constructor(dirPath: string) {
    this.dirPath = path.resolve(dirPath);
  }

  private _safeFilePath(key: string): string | null {
    const clean = String(key || '').trim();
    if (!clean || clean.includes('/') || clean.includes('\\') || clean.includes('..')) {
      return null;
    }
    const target = path.resolve(this.dirPath, clean);
    if (!target.startsWith(this.dirPath + path.sep) && target !== this.dirPath) {
      return null;
    }
    return target;
  }

  async getSecret(key: string): Promise<string | undefined> {
    const target = this._safeFilePath(key);
    if (!target) return undefined;
    try {
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return undefined;
      const val = fs.readFileSync(target, 'utf8').trim();
      return val.length > 0 ? val : undefined;
    } catch {
      return undefined;
    }
  }

  async getAll(keys?: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    if (!fs.existsSync(this.dirPath)) return out;
    const names = keys && keys.length > 0
      ? keys
      : fs.readdirSync(this.dirPath).filter((f) => !f.startsWith('.'));
    for (const k of names) {
      const val = await this.getSecret(k);
      if (val !== undefined) out[k] = val;
    }
    return out;
  }
}

export interface VaultSecretProviderOptions {
  /** Base Vault address, e.g. https://vault.internal:8200 */
  address: string;
  /** Vault token (X-Vault-Token) */
  token: string;
  /** KV v2 secret path, e.g. secret/data/omega */
  secretPath: string;
  /** Optional Vault Enterprise namespace */
  namespace?: string;
  /** Cache TTL in ms (default 60s) */
  cacheTtlMs?: number;
}

/**
 * Zero-dependency HashiCorp Vault KV v2 (and compatible REST sidecar) secret provider.
 */
export class VaultSecretProvider implements SecretProvider {
  readonly name = 'vault';
  private _opts: VaultSecretProviderOptions;
  private _cache: Record<string, string> | null = null;
  private _expiresAt = 0;

  constructor(options: VaultSecretProviderOptions) {
    this._opts = options;
  }

  async fetchBundle(force = false): Promise<Record<string, string>> {
    const now = Date.now();
    if (!force && this._cache && now < this._expiresAt) {
      return this._cache;
    }
    const base = this._opts.address.replace(/\/+$/, '');
    const cleanPath = this._opts.secretPath.replace(/^\/+/, '');
    const url = `${base}/v1/${cleanPath}`;
    const headers: Record<string, string> = {
      'X-Vault-Token': this._opts.token,
      Accept: 'application/json'
    };
    if (this._opts.namespace) {
      headers['X-Vault-Namespace'] = this._opts.namespace;
    }

    const res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(5_000)
    });
    if (!res.ok) {
      throw new Error(`Vault secret fetch failed with HTTP ${res.status}`);
    }
    const json = (await res.json()) as Record<string, any>;
    // Support both KV v2 ({ data: { data: { ... } } }) and KV v1 ({ data: { ... } })
    const rawData =
      json?.data?.data && typeof json.data.data === 'object'
        ? json.data.data
        : json?.data && typeof json.data === 'object'
          ? json.data
          : {};

    const bundle: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawData)) {
      if (v !== null && v !== undefined && String(v).length > 0) {
        bundle[k] = String(v);
      }
    }
    this._cache = bundle;
    this._expiresAt = Date.now() + Math.max(5_000, this._opts.cacheTtlMs ?? 60_000);
    return bundle;
  }

  async getSecret(key: string): Promise<string | undefined> {
    const bundle = await this.fetchBundle(false);
    return bundle[key];
  }

  async getAll(keys?: string[]): Promise<Record<string, string>> {
    const bundle = await this.fetchBundle(true);
    if (!keys || keys.length === 0) return { ...bundle };
    const out: Record<string, string> = {};
    for (const k of keys) {
      if (bundle[k] !== undefined) out[k] = bundle[k];
    }
    return out;
  }
}

export const DEFAULT_HOT_RELOAD_SECRET_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'KIMI_API_KEY',
  'QWEN_API_KEY',
  'GLM_API_KEY',
  'HF_TOKEN',
  'OM_GATEWAY_TOKEN',
  'OM_JWT_SECRET'
];

/**
 * Chains multiple SecretProviders in priority order (e.g., Vault -> K8s Dir -> Env)
 * and supports zero-downtime hot reload into process.env.
 */
export class CompositeSecretProvider implements SecretProvider {
  readonly name = 'composite';
  readonly providers: SecretProvider[];

  constructor(providers: SecretProvider[]) {
    this.providers = providers;
  }

  async getSecret(key: string): Promise<string | undefined> {
    for (const p of this.providers) {
      try {
        const val = await p.getSecret(key);
        if (val !== undefined) return val;
      } catch {
        // Fall through to next provider
      }
    }
    return undefined;
  }

  async reloadIntoEnv(keys: string[] = DEFAULT_HOT_RELOAD_SECRET_KEYS): Promise<{
    updated: string[];
    sources: Record<string, string>;
    errors: string[];
  }> {
    const updated: string[] = [];
    const sources: Record<string, string> = {};
    const errors: string[] = [];
    const resolved: Record<string, { value: string; source: string }> = {};

    // Query in reverse priority so higher-priority providers win
    for (let i = this.providers.length - 1; i >= 0; i--) {
      const p = this.providers[i];
      try {
        const map = p.getAll ? await p.getAll(keys) : {};
        for (const [k, v] of Object.entries(map)) {
          resolved[k] = { value: v, source: p.name };
        }
      } catch (err: any) {
        errors.push(`${p.name}: ${err?.message || String(err)}`);
      }
    }

    for (const [k, entry] of Object.entries(resolved)) {
      if (process.env[k] !== entry.value) {
        process.env[k] = entry.value;
        updated.push(k);
      }
      sources[k] = entry.source;
    }

    return { updated, sources, errors };
  }
}

export interface SecretManagerConfig {
  secretsDir?: string;
  vault?: Partial<VaultSecretProviderOptions>;
  providers?: SecretProvider[];
}

/**
 * Build a CompositeSecretProvider from config and standard environment variables:
 * - VAULT_ADDR + VAULT_TOKEN + OM_VAULT_SECRET_PATH
 * - OM_SECRETS_DIR (Kubernetes / Docker / Vault Agent mounted secret directory)
 * - process.env fallback
 */
export function createSecretProvider(config: SecretManagerConfig = {}): CompositeSecretProvider {
  if (Array.isArray(config.providers) && config.providers.length > 0) {
    return new CompositeSecretProvider(config.providers);
  }
  const providers: SecretProvider[] = [];
  const vaultAddr = config.vault?.address || process.env.VAULT_ADDR || '';
  const vaultToken = config.vault?.token || process.env.VAULT_TOKEN || '';
  const vaultPath = config.vault?.secretPath || process.env.OM_VAULT_SECRET_PATH || '';
  if (vaultAddr && vaultToken && vaultPath) {
    providers.push(
      new VaultSecretProvider({
        address: vaultAddr,
        token: vaultToken,
        secretPath: vaultPath,
        namespace: config.vault?.namespace || process.env.VAULT_NAMESPACE || undefined,
        cacheTtlMs: config.vault?.cacheTtlMs
      })
    );
  }
  const secretsDir = config.secretsDir || process.env.OM_SECRETS_DIR || '';
  if (secretsDir) {
    providers.push(new DirSecretProvider(secretsDir));
  }
  providers.push(new EnvSecretProvider());
  return new CompositeSecretProvider(providers);
}
