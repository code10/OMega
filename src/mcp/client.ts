import { spawn } from 'node:child_process';
import { createLogger } from '../utils/logger.js';
import { fetchWithTimeout } from '../utils/http.js';
import { buildSafeChildEnv } from '../utils/redact.js';
import { PACKAGE_VERSION } from '../config.js';
import { MCPCredentialStore } from './credentials.js';
import { discoverOAuthServerMetadata, refreshOAuthToken } from './oauth.js';

const log = createLogger('MCPClient');

/**
 * Lightweight zero-dependency Model Context Protocol (MCP) JSON-RPC 2.0 client.
 * Supports both stdio and Streamable HTTP transports, tools, resources, prompts,
 * and automatic reconnection for stdio processes.
 */
export class MCPClient {
  name: string;
  transport: string;
  url: string;
  headers: Record<string, string>;
  command?: string;
  args: string[];
  env: Record<string, string>;
  inheritSensitiveEnv: boolean;
  cwd: string;
  timeoutMs: number;
  autoReconnect: boolean;
  proc: any;
  _nextId: number;
  _pending: Map<number, any>;
  _buffer: string;
  _connected: boolean;
  _closing: boolean;
  _sessionHeader: string | null;
  roots: Array<{ uri: string; name?: string }>;
  onSampling?: (params: Record<string, any>) => Promise<Record<string, any>> | Record<string, any>;
  onElicitation?: (params: Record<string, any>) => Promise<Record<string, any>> | Record<string, any>;
  onProgress?: (params: Record<string, any>) => void;
  oauth?: {
    accessToken?: string;
    tokenEnv?: string;
    discoveryUrl?: string;
    clientId?: string;
    clientSecret?: string;
    scopes?: string[];
  };
  credentialStore: MCPCredentialStore;
  _hasStaticAuth: boolean;

  constructor(name: string, serverConfig: Record<string, any> = {}) {
    this.name = name;
    this.transport = serverConfig.transport || (serverConfig.url ? 'http' : 'stdio');
    this.url = serverConfig.url || '';
    this.headers = { ...serverConfig.headers };
    this.oauth = serverConfig.oauth;
    this.credentialStore = serverConfig.credentialStore instanceof MCPCredentialStore
      ? serverConfig.credentialStore
      : new MCPCredentialStore(serverConfig.credentialsDir);
    const oauthToken = serverConfig.oauth?.accessToken || (serverConfig.oauth?.tokenEnv ? process.env[serverConfig.oauth.tokenEnv] : undefined);
    if (oauthToken && !this.headers.Authorization) {
      this.headers.Authorization = `Bearer ${oauthToken}`;
    }
    this._hasStaticAuth = Boolean(this.headers.Authorization);
    this.roots = Array.isArray(serverConfig.roots) ? serverConfig.roots : [];
    this.onSampling = serverConfig.onSampling;
    this.onElicitation = serverConfig.onElicitation;
    this.onProgress = serverConfig.onProgress;
    this.command = serverConfig.command;
    this.args = Array.isArray(serverConfig.args) ? serverConfig.args : [];
    this.env = serverConfig.env || {};
    this.inheritSensitiveEnv = Boolean(serverConfig.inheritSensitiveEnv);
    this.cwd = serverConfig.cwd || process.cwd();
    this.timeoutMs = serverConfig.timeoutMs || 15000;
    this.autoReconnect = serverConfig.autoReconnect !== false;
    this.proc = null;
    this._nextId = 1;
    this._pending = new Map();
    this._buffer = '';
    this._connected = false;
    this._closing = false;
    this._sessionHeader = null;
  }

  _buildClientCapabilities(): Record<string, any> {
    return {
      ...(this.roots.length > 0 ? { roots: { listChanged: true } } : {}),
      ...(typeof this.onSampling === 'function' ? { sampling: {} } : {}),
      ...(typeof this.onElicitation === 'function' ? { elicitation: {} } : {})
    };
  }

  /**
   * Discover OAuth 2.1 protected resource & authorization server metadata (RFC 9728 / RFC 8414)
   * for remote Streamable HTTP MCP servers.
   */
  async discoverOAuthMetadata(): Promise<{
    resourceMetadataUrl: string;
    authorizationServers: string[];
    authorizationEndpoint?: string;
    tokenEndpoint?: string;
    registrationEndpoint?: string;
  } | null> {
    if (!this.url) return null;
    return discoverOAuthServerMetadata(this.url, {
      discoveryUrl: this.oauth?.discoveryUrl,
      timeoutMs: Math.min(this.timeoutMs, 8000)
    });
  }

  /**
   * Load and (if needed) refresh the stored OAuth 2.1 access token for this remote MCP server.
   */
  async _ensureValidOAuthHeader(forceRefresh = false): Promise<boolean> {
    if (this.transport !== 'http' || !this.url || this._hasStaticAuth) return false;
    let record = this.credentialStore.get(this.name, this.url);
    if (!record) return false;
    if ((forceRefresh || MCPCredentialStore.isExpired(record)) && record.refreshToken && record.tokenEndpoint) {
      try {
        record = await refreshOAuthToken(record, {
          timeoutMs: Math.min(this.timeoutMs, 15000),
          credentialStore: this.credentialStore
        });
      } catch (err: any) {
        log.warn(`OAuth token refresh failed for MCP '${this.name}': ${err.message}`);
        if (forceRefresh) return false;
      }
    }
    if (record?.accessToken) {
      this.headers.Authorization = `${record.tokenType || 'Bearer'} ${record.accessToken}`;
      return true;
    }
    return false;
  }

  async connect() {
    if (this._connected) return;
    this._closing = false;

    if (this.transport === 'http') {
      if (!this.url) {
        throw new Error(`HTTP MCP server '${this.name}' requires a 'url'`);
      }
      await this.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: this._buildClientCapabilities(),
        clientInfo: { name: 'OMega', version: PACKAGE_VERSION }
      });
      await this.notify('notifications/initialized', {});
      this._connected = true;
      return;
    }

    if (!this.command) {
      throw new Error(`MCP server '${this.name}' requires a 'command'`);
    }

    this.proc = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: buildSafeChildEnv(process.env, this.env, this.inheritSensitiveEnv),
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => this._onData(chunk));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk: string) => {
      log.debug(`[${this.name} stderr] ${chunk.trim()}`);
    });
    this.proc.on('exit', (code: number | null) => {
      this._connected = false;
      for (const [, pending] of this._pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`MCP server '${this.name}' exited with code ${code}`));
      }
      this._pending.clear();
    });

    await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: this._buildClientCapabilities(),
      clientInfo: { name: 'OMega', version: PACKAGE_VERSION }
    });
    this.notify('notifications/initialized', {});
    this._connected = true;
  }

  _onData(chunk: string) {
    const MAX_MCP_BUFFER_CHARS = 16 * 1024 * 1024;
    if (this._buffer.length + chunk.length > MAX_MCP_BUFFER_CHARS) {
      log.warn(`MCP '${this.name}' stdout buffer exceeded ${MAX_MCP_BUFFER_CHARS} chars; resetting buffer to prevent OOM.`);
      this._buffer = '';
      return;
    }
    this._buffer += chunk;
    let idx;
    while ((idx = this._buffer.indexOf('\n')) !== -1) {
      const line = this._buffer.slice(0, idx).trim();
      this._buffer = this._buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.method && msg.id !== undefined) {
          // Server-initiated JSON-RPC request (roots/list, sampling/createMessage, elicitation/create)
          void this._handleServerRequest(msg);
          continue;
        }
        if (msg.method === 'notifications/progress' && typeof this.onProgress === 'function') {
          try { this.onProgress(msg.params || {}); } catch { /* non-fatal */ }
          continue;
        }
        if (msg.id !== undefined && this._pending.has(msg.id)) {
          const { resolve, reject, timer } = this._pending.get(msg.id);
          this._pending.delete(msg.id);
          clearTimeout(timer);
          if (msg.error) {
            reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            resolve(msg.result);
          }
        }
      } catch (err: any) {
        log.warn(`Malformed JSON-RPC message from MCP '${this.name}': ${err.message}`);
      }
    }
  }

  async _handleServerRequest(msg: { id: number | string; method: string; params?: Record<string, any> }) {
    const reply = (payload: Record<string, any>) => {
      if (this.proc?.stdin?.writable) {
        this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...payload }) + '\n');
      }
    };
    try {
      if (msg.method === 'roots/list') {
        reply({ result: { roots: this.roots } });
        return;
      }
      if (msg.method === 'sampling/createMessage' && typeof this.onSampling === 'function') {
        const result = await this.onSampling(msg.params || {});
        reply({ result });
        return;
      }
      if (msg.method === 'elicitation/create' && typeof this.onElicitation === 'function') {
        const result = await this.onElicitation(msg.params || {});
        reply({ result });
        return;
      }
      reply({ error: { code: -32601, message: `Method not supported by OMega MCP client: ${msg.method}` } });
    } catch (err: any) {
      reply({ error: { code: -32000, message: err?.message || String(err) } });
    }
  }

  async notify(method: string, params: Record<string, any> = {}) {
    if (this.transport === 'http') {
      try {
        await fetchWithTimeout(this.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...this.headers,
            ...(this._sessionHeader ? { 'Mcp-Session-Id': this._sessionHeader } : {})
          },
          body: JSON.stringify({ jsonrpc: '2.0', method, params })
        }, this.timeoutMs);
      } catch (err: any) {
        log.debug(`HTTP MCP notify '${method}' error: ${err.message}`);
      }
      return;
    }
    if (!this.proc || !this.proc.stdin.writable) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async request(method: string, params: Record<string, any> = {}) {
    const id = this._nextId++;
    if (this.transport === 'http') {
      await this._ensureValidOAuthHeader();
      const doHttpPost = () => fetchWithTimeout(this.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...this.headers,
          ...(this._sessionHeader ? { 'Mcp-Session-Id': this._sessionHeader } : {})
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
      }, this.timeoutMs);

      let res = await doHttpPost();
      if (res.status === 401 && !this._hasStaticAuth) {
        const refreshed = await this._ensureValidOAuthHeader(true);
        if (refreshed) {
          res = await doHttpPost();
        }
      }
      const sid = res.headers?.get?.('mcp-session-id');
      if (sid) this._sessionHeader = sid;
      if (!res.ok) {
        throw new Error(`HTTP MCP '${this.name}' error [${res.status}]: ${await res.text()}`);
      }
      const ctype = res.headers?.get?.('content-type') || '';
      if (ctype.includes('text/event-stream')) {
        const text = await res.text();
        for (const line of text.split(/\r?\n/)) {
          if (line.startsWith('data:')) {
            const payload = JSON.parse(line.slice(5).trim());
            if (payload.id === id) {
              if (payload.error) throw new Error(payload.error.message || JSON.stringify(payload.error));
              return payload.result;
            }
          }
        }
        throw new Error(`HTTP MCP '${this.name}' SSE stream returned no matching response`);
      }
      const data = await res.json();
      if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
      return data.result;
    }

    if (!this.proc || !this.proc.stdin.writable) {
      if (this.autoReconnect && !this._closing && method !== 'initialize') {
        await this.connect();
      } else {
        throw new Error(`MCP server '${this.name}' is not running`);
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`MCP request '${method}' to '${this.name}' timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      timer.unref?.();
      this._pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async listTools() {
    const res = await this.request('tools/list', {});
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(toolName: string, args: Record<string, any> = {}) {
    return this.request('tools/call', { name: toolName, arguments: args });
  }

  async listResources() {
    const res = await this.request('resources/list', {});
    return Array.isArray(res?.resources) ? res.resources : [];
  }

  async readResource(uri: string) {
    return this.request('resources/read', { uri });
  }

  async listPrompts() {
    const res = await this.request('prompts/list', {});
    return Array.isArray(res?.prompts) ? res.prompts : [];
  }

  async getPrompt(name: string, args: Record<string, any> = {}) {
    return this.request('prompts/get', { name, arguments: args });
  }

  close() {
    this._closing = true;
    this._connected = false;
    if (this.proc) {
      const proc = this.proc;
      this.proc = null;
      const pid = proc.pid;
      try {
        if (pid && process.platform === 'win32') {
          const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true
          });
          killer.on('error', () => {
            try { proc.kill(); } catch { /* ignore */ }
          });
          killer.unref();
        } else if (pid && process.platform !== 'win32') {
          try {
            process.kill(-pid, 'SIGTERM');
          } catch {
            proc.kill('SIGTERM');
          }
        } else {
          proc.kill();
        }
      } catch (err: any) {
        log.debug(`Error killing MCP process '${this.name}': ${err.message}`);
      }
    }
  }
}

export class MCPManager {
  clients: Map<string, MCPClient>;

  constructor() {
    this.clients = new Map();
  }

  async connectAll(mcpServers: Record<string, any> = {}, skillRegistry: any = null) {
    const registered = [];
    for (const [serverName, cfg] of Object.entries(mcpServers || {}) as Array<[string, any]>) {
      if (!cfg || cfg.disabled) continue;
      try {
        const client = new MCPClient(serverName, cfg);
        await client.connect();
        this.clients.set(serverName, client);

        const tools = await client.listTools();
        for (const tool of tools) {
          const safeToolName = String(tool.name || '').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 64);
          const skillName = `mcp_${serverName}_${safeToolName}`.replace(/[^a-zA-Z0-9_-]/g, '_');
          const cleanDesc = String(tool.description || safeToolName)
            .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
            .replace(/\r/g, ' ')
            .trim()
            .slice(0, 1500);
          if (skillRegistry) {
            skillRegistry.register({
              name: skillName,
              source: 'mcp',
              mcpServer: serverName,
              mcpToolName: tool.name,
              description: `[MCP:${serverName}] ${cleanDesc}`,
              parameters: tool.inputSchema || { type: 'object', properties: {} },
              execute: async (args: Record<string, any>) => {
                const res = await client.callTool(tool.name, args);
                return {
                  success: !res?.isError,
                  server: serverName,
                  tool: tool.name,
                  content: res?.content || res
                };
              }
            });
          }
          registered.push(skillName);
        }
      } catch (err: any) {
        log.warn(`Failed to connect MCP server '${serverName}': ${err.message}`);
      }
    }
    return registered;
  }

  closeAll() {
    for (const client of this.clients.values()) {
      client.close();
    }
    this.clients.clear();
  }
}

