import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface EncryptedVaultFile {
  version: 1;
  algorithm: 'aes-256-gcm';
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

/**
 * Lightweight AES-256-GCM encrypted local API key store (`~/.omega/keys.enc.json`)
 * so provider credentials never need to sit in plaintext `.env` files.
 */
export class EncryptedKeyVault {
  filePath: string;
  private _passphrase: string;
  private _entries: Record<string, string[]>;

  constructor(options: { filePath?: string; passphrase?: string } = {}) {
    this.filePath = options.filePath || path.join(os.homedir(), '.omega', 'keys.enc.json');
    this._passphrase =
      options.passphrase ||
      process.env.OM_VAULT_PASSPHRASE ||
      `${os.hostname()}:${os.userInfo().username}:omega-local-vault`;
    this._entries = {};
  }

  private _deriveKey(salt: Buffer): Buffer {
    return crypto.scryptSync(this._passphrase, salt, 32);
  }

  load(): Record<string, string[]> {
    if (!fs.existsSync(this.filePath)) {
      this._entries = {};
      return {};
    }
    const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as EncryptedVaultFile;
    if (raw.version !== 1 || raw.algorithm !== 'aes-256-gcm') {
      throw new Error('Unsupported encrypted key vault format');
    }
    const salt = Buffer.from(raw.salt, 'base64');
    const iv = Buffer.from(raw.iv, 'base64');
    const tag = Buffer.from(raw.tag, 'base64');
    const ciphertext = Buffer.from(raw.ciphertext, 'base64');
    const key = this._deriveKey(salt);

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted);
    this._entries = typeof parsed === 'object' && parsed !== null ? parsed : {};
    return { ...this._entries };
  }

  save(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = this._deriveKey(salt);

    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(this._entries), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    const payload: EncryptedVaultFile = {
      version: 1,
      algorithm: 'aes-256-gcm',
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64')
    };

    fs.writeFileSync(this.filePath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
  }

  setKeys(provider: string, apiKeys: string | string[]): void {
    const p = String(provider || '').trim().toLowerCase();
    if (!p) throw new Error('Provider name is required');
    const list = (Array.isArray(apiKeys) ? apiKeys : [apiKeys])
      .map((k) => String(k || '').trim())
      .filter(Boolean);
    this._entries[p] = Array.from(new Set(list));
  }

  getKeys(provider: string): string[] {
    const p = String(provider || '').trim().toLowerCase();
    return [...(this._entries[p] || [])];
  }

  deleteProvider(provider: string): boolean {
    const p = String(provider || '').trim().toLowerCase();
    if (!(p in this._entries)) return false;
    delete this._entries[p];
    return true;
  }

  listProviders(): string[] {
    return Object.keys(this._entries).sort();
  }
}
