import crypto from 'node:crypto';
import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { OMAgent } from '../agent.js';
import { PACKAGE_VERSION } from '../config.js';
import type { ChatAttachment, OMAgentOptions } from '../types.js';

export const ACP_PROTOCOL_VERSION = 1;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number;
  method: string;
  params?: Record<string, any>;
}

interface ACPSessionState {
  sessionId: string;
  cwd: string;
  agent: OMAgent;
  activeAbort: AbortController | null;
}

export interface OMACPServerOptions {
  input?: Readable;
  output?: Writable;
  agentOverrides?: OMAgentOptions;
  agentFactory?: (options: OMAgentOptions) => OMAgent;
}

function classifyToolKind(toolName: string): 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'other' {
  const n = String(toolName || '').toLowerCase();
  if (/^(read_file|list_dir|file_outline|go_to_definition|find_references|get_diagnostics|get_workspace_diagnostics|repo_map|read_memory|git_status|git_diff|git_log)$/.test(n)) {
    return 'read';
  }
  if (/^(write_file|patch_file|save_memory)$/.test(n)) return 'edit';
  if (/^delete_file$/.test(n)) return 'delete';
  if (/^move_file$/.test(n)) return 'move';
  if (/^(search_files|search_web|search_memory)$/.test(n)) return 'search';
  if (/^(exec_command|terminal_)/.test(n)) return 'execute';
  if (/^(fetch_page|http_request|browser_)/.test(n)) return 'fetch';
  return 'other';
}

function formatToolTitle(name: string, args: Record<string, unknown> | undefined): string {
  if (!args || typeof args !== 'object') return name;
  const target =
    args.path || args.command || args.query || args.url || args.pattern || args.from;
  if (typeof target === 'string' && target.trim()) {
    const trimmed = target.trim();
    const short = trimmed.length > 80 ? `${trimmed.slice(0, 77)}...` : trimmed;
    return `${name}: ${short}`;
  }
  return name;
}

/**
 * Extract plain prompt text and multimodal attachments from ACP ContentBlock[] payloads.
 */
export function extractACPPrompt(blocks: unknown): { text: string; attachments: ChatAttachment[] } {
  if (typeof blocks === 'string') {
    return { text: blocks, attachments: [] };
  }
  if (!Array.isArray(blocks)) {
    return { text: '', attachments: [] };
  }

  const textParts: string[] = [];
  const attachments: ChatAttachment[] = [];

  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, any>;
    if (b.type === 'text' && typeof b.text === 'string') {
      textParts.push(b.text);
    } else if (b.type === 'resource' && b.resource && typeof b.resource === 'object') {
      const uri = b.resource.uri || 'embedded-resource';
      if (typeof b.resource.text === 'string') {
        textParts.push(`[Resource: ${uri}]\n${b.resource.text}`);
      } else if (typeof b.resource.blob === 'string') {
        attachments.push({
          type: 'file',
          mimeType: b.resource.mimeType || 'application/octet-stream',
          data: b.resource.blob,
          name: String(uri)
        });
      }
    } else if (b.type === 'resource_link' && typeof b.uri === 'string') {
      const label = b.name || b.title || b.uri;
      textParts.push(`[Resource Link: ${label} (${b.uri})]`);
    } else if (b.type === 'image') {
      if (typeof b.data === 'string') {
        attachments.push({
          type: 'image',
          mimeType: b.mimeType || 'image/png',
          data: b.data
        });
      } else if (typeof b.uri === 'string') {
        attachments.push({
          type: 'image',
          mimeType: b.mimeType || 'image/png',
          url: b.uri
        });
      }
    }
  }

  return {
    text: textParts.join('\n\n').trim(),
    attachments
  };
}

/**
 * Agent Client Protocol (ACP) JSON-RPC 2.0 server over line-delimited stdio.
 * Allows editors like Zed and JetBrains to spawn and drive OMega natively via `omega --acp`.
 */
export class OMACPServer {
  private input: Readable;
  private output: Writable;
  private agentOverrides: OMAgentOptions;
  private agentFactory: (options: OMAgentOptions) => OMAgent;
  private sessions = new Map<string, ACPSessionState>();
  private rl: readline.Interface | null = null;
  private initialized = false;
  private closed = false;

  constructor(options: OMACPServerOptions = {}) {
    this.input = options.input || process.stdin;
    this.output = options.output || process.stdout;
    this.agentOverrides = options.agentOverrides || {};
    this.agentFactory = options.agentFactory || ((opts) => new OMAgent(opts));
  }

  private writeMessage(payload: Record<string, unknown>) {
    if (this.closed) return;
    this.output.write(`${JSON.stringify(payload)}\n`);
  }

  private sendResult(id: string | number, result: unknown) {
    this.writeMessage({ jsonrpc: '2.0', id, result });
  }

  private sendError(id: string | number | null, code: number, message: string, data?: unknown) {
    const payload: Record<string, unknown> = {
      jsonrpc: '2.0',
      ...(id !== null ? { id } : {}),
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {})
      }
    };
    this.writeMessage(payload);
  }

  private sendNotification(method: string, params: Record<string, unknown>) {
    this.writeMessage({ jsonrpc: '2.0', method, params });
  }

  private emitSessionUpdate(sessionId: string, update: Record<string, unknown>) {
    this.sendNotification('session/update', { sessionId, update });
  }

  /**
   * Handle a single parsed JSON-RPC 2.0 message.
   */
  async handleMessage(msg: JsonRpcRequest): Promise<void> {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (msg && (typeof msg.id === 'string' || typeof msg.id === 'number')) {
        this.sendError(msg.id, -32600, 'Invalid Request');
      }
      return;
    }

    const hasId = typeof msg.id === 'string' || typeof msg.id === 'number';
    const id = hasId ? (msg.id as string | number) : null;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    try {
      switch (msg.method) {
        case 'initialize': {
          this.initialized = true;
          const requestedVersion = typeof params.protocolVersion === 'number' ? params.protocolVersion : ACP_PROTOCOL_VERSION;
          const negotiatedVersion = Math.min(requestedVersion, ACP_PROTOCOL_VERSION);
          const result = {
            protocolVersion: negotiatedVersion,
            agentInfo: {
              name: 'omega-harness',
              title: 'OMega',
              version: PACKAGE_VERSION
            },
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: {
                image: true,
                audio: false,
                embeddedContext: true
              }
            },
            authMethods: []
          };
          if (id !== null) this.sendResult(id, result);
          return;
        }

        case 'authenticate': {
          if (id !== null) this.sendResult(id, {});
          return;
        }

        case 'session/new': {
          const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : process.cwd();
          const sessionId = `om_acp_${crypto.randomBytes(8).toString('hex')}`;

          // Map HTTP/SSE MCP servers passed by the ACP client if present
          const mcpServers: Record<string, { url: string; enabled: boolean }> = {};
          if (Array.isArray(params.mcpServers)) {
            for (const srv of params.mcpServers) {
              if (srv && typeof srv === 'object' && typeof srv.name === 'string' && typeof srv.url === 'string') {
                mcpServers[srv.name] = { url: srv.url, enabled: true };
              }
            }
          }

          const agent = this.agentFactory({
            ...this.agentOverrides,
            workspaceDir: cwd,
            sessionId,
            confirmCommand: null,
            ...(Object.keys(mcpServers).length > 0
              ? { mcpServers: { ...this.agentOverrides.mcpServers, ...mcpServers } }
              : {})
          });
          await agent.init();

          this.sessions.set(sessionId, {
            sessionId,
            cwd,
            agent,
            activeAbort: null
          });

          if (id !== null) {
            this.sendResult(id, { sessionId });
          }
          return;
        }

        case 'session/load': {
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
          if (!sessionId) {
            if (id !== null) this.sendError(id, -32602, 'sessionId is required for session/load');
            return;
          }

          let session = this.sessions.get(sessionId);
          if (!session) {
            const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : process.cwd();
            const mcpServers: Record<string, { url: string; enabled: boolean }> = {};
            if (Array.isArray(params.mcpServers)) {
              for (const srv of params.mcpServers) {
                if (srv && typeof srv === 'object' && typeof srv.name === 'string' && typeof srv.url === 'string') {
                  mcpServers[srv.name] = { url: srv.url, enabled: true };
                }
              }
            }

            const agent = this.agentFactory({
              ...this.agentOverrides,
              workspaceDir: cwd,
              sessionId,
              confirmCommand: null,
              ...(Object.keys(mcpServers).length > 0
                ? { mcpServers: { ...this.agentOverrides.mcpServers, ...mcpServers } }
                : {})
            });
            await agent.init();

            try {
              agent.resumeSession(sessionId);
            } catch {
              // Session may not have persisted turns yet; start cleanly with the requested sessionId
              agent.sessionId = sessionId;
            }

            session = {
              sessionId,
              cwd,
              agent,
              activeAbort: null
            };
            this.sessions.set(sessionId, session);
          }

          // Replay prior conversation turns to the ACP client per ACP session/load spec
          for (const msg of session.agent.history || []) {
            const text = typeof msg.content === 'string' ? msg.content : '';
            if (!text) continue;
            if (msg.role === 'user') {
              this.emitSessionUpdate(sessionId, {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text }
              });
            } else if (msg.role === 'assistant') {
              this.emitSessionUpdate(sessionId, {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text }
              });
            }
          }

          if (id !== null) {
            this.sendResult(id, {});
          }
          return;
        }

        case 'session/prompt': {
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
          const session = this.sessions.get(sessionId);
          if (!session) {
            if (id !== null) this.sendError(id, -32602, `Unknown sessionId "${sessionId}"`);
            return;
          }

          const { text, attachments } = extractACPPrompt(params.prompt);
          if (!text && attachments.length === 0) {
            if (id !== null) this.sendError(id, -32602, 'Prompt content is empty');
            return;
          }

          const abortController = new AbortController();
          session.activeAbort = abortController;

          let streamedAnyToken = false;
          let toolSeq = 0;
          const activeToolIds = new Map<string, string[]>();

          const onThought = ({ content }: { content?: string }) => {
            if (!content) return;
            this.emitSessionUpdate(sessionId, {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: String(content) }
            });
          };

          const onToolStart = ({ name, args }: { name: string; args?: Record<string, unknown> }) => {
            const toolCallId = `${sessionId}_tc_${++toolSeq}`;
            const queue = activeToolIds.get(name) || [];
            queue.push(toolCallId);
            activeToolIds.set(name, queue);

            this.emitSessionUpdate(sessionId, {
              sessionUpdate: 'tool_call',
              toolCallId,
              title: formatToolTitle(name, args),
              kind: classifyToolKind(name),
              status: 'in_progress',
              rawInput: args || {}
            });
          };

          const onToolEnd = ({ name, result }: { name: string; result?: Record<string, unknown> }) => {
            const queue = activeToolIds.get(name);
            const toolCallId = queue && queue.length > 0 ? queue.shift()! : `${sessionId}_tc_${++toolSeq}`;
            const failed = result?.success === false;
            const outputText = typeof result === 'string' ? result : JSON.stringify(result ?? {});

            this.emitSessionUpdate(sessionId, {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: failed ? 'failed' : 'completed',
              content: [
                {
                  type: 'content',
                  content: {
                    type: 'text',
                    text: outputText.length > 4000 ? `${outputText.slice(0, 4000)}...` : outputText
                  }
                }
              ],
              rawOutput: result ?? {}
            });
          };

          session.agent.on('thought', onThought);
          session.agent.on('tool_start', onToolStart);
          session.agent.on('tool_end', onToolEnd);

          try {
            const res = await session.agent.run(text || 'Inspect the attached content.', {
              ...(attachments.length > 0 ? { attachments } : {}),
              signal: abortController.signal,
              onToken: (token: string) => {
                if (!token) return;
                streamedAnyToken = true;
                this.emitSessionUpdate(sessionId, {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: token }
                });
              }
            });

            if (abortController.signal.aborted || res.aborted) {
              if (id !== null) this.sendResult(id, { stopReason: 'cancelled' });
              return;
            }

            if (!streamedAnyToken && res.content) {
              this.emitSessionUpdate(sessionId, {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: String(res.content) }
              });
            }

            if (id !== null) {
              this.sendResult(id, { stopReason: 'end_turn' });
            }
          } catch (err: any) {
            if (abortController.signal.aborted || err?.name === 'AbortError') {
              if (id !== null) this.sendResult(id, { stopReason: 'cancelled' });
            } else if (id !== null) {
              this.sendError(id, -32603, err?.message || 'Agent execution failed');
            }
          } finally {
            session.agent.off('thought', onThought);
            session.agent.off('tool_start', onToolStart);
            session.agent.off('tool_end', onToolEnd);
            if (session.activeAbort === abortController) {
              session.activeAbort = null;
            }
          }
          return;
        }

        case 'session/cancel': {
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
          const session = this.sessions.get(sessionId);
          if (session?.activeAbort) {
            session.activeAbort.abort();
          }
          if (id !== null) this.sendResult(id, {});
          return;
        }

        case 'session/set_mode': {
          // Acknowledge mode changes cleanly (e.g. plan/code modes from ACP clients)
          const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
          const session = this.sessions.get(sessionId);
          if (!session) {
            if (id !== null) this.sendError(id, -32602, `Unknown sessionId "${sessionId}"`);
            return;
          }
          if (typeof params.modeId === 'string') {
            session.agent.config.planMode = params.modeId === 'plan';
          }
          if (id !== null) this.sendResult(id, {});
          return;
        }

        default: {
          if (id !== null) {
            this.sendError(id, -32601, `Method not found: ${msg.method}`);
          }
        }
      }
    } catch (err: any) {
      if (id !== null) {
        this.sendError(id, -32603, err?.message || 'Internal error');
      }
    }
  }

  /**
   * Start listening for line-delimited JSON-RPC messages on `input`.
   * Resolves when `input` closes.
   */
  start(): Promise<void> {
    return new Promise((resolve) => {
      this.rl = readline.createInterface({
        input: this.input,
        crlfDelay: Infinity
      });

      this.rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: JsonRpcRequest;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          this.sendError(null, -32700, 'Parse error');
          return;
        }
        void this.handleMessage(parsed);
      });

      this.rl.on('close', () => {
        void this.close().finally(resolve);
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.rl) {
      try {
        this.rl.close();
      } catch (_) {}
      this.rl = null;
    }
    for (const session of this.sessions.values()) {
      try {
        session.activeAbort?.abort();
      } catch (_) {}
      try {
        await session.agent.close();
      } catch (_) {}
    }
    this.sessions.clear();
  }

  get isInitialized(): boolean {
    return this.initialized;
  }
}

/**
 * Convenience entry point for launching OMega as an ACP stdio agent (`omega --acp`).
 * Redirects `console.log`/`info`/`warn` to stderr so stdout remains a clean JSON-RPC transport.
 */
export async function startACPServer(options: OMACPServerOptions = {}): Promise<void> {
  const writeStderr = (...args: unknown[]) => {
    const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    process.stderr.write(`${line}\n`);
  };
  console.log = writeStderr;
  console.info = writeStderr;
  console.warn = writeStderr;

  const server = new OMACPServer(options);
  const onSignal = () => {
    void server.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  await server.start();
}
