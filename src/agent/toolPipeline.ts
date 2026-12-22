import { OMSelfHealer, type SelfHealResult } from '../selfHeal.js';
import { runDeclarativeHooks, type DeclarativeHooksConfig } from './declarativeHooks.js';
import type { OMAgent } from '../agent.js';
import type { ConfirmCommandHandler, SkillResult, ToolCall, ToolSideEffectClass } from '../types.js';

export const READ_ONLY_TOOLS = new Set<string>([
  'read_file',
  'list_dir',
  'search_files',
  'file_outline',
  'go_to_definition',
  'find_references',
  'get_diagnostics',
  'get_workspace_diagnostics',
  'repo_map',
  'git_status',
  'git_diff',
  'read_memory',
  'search_memory',
  'get_system_info',
  'get_current_time',
  'list_models',
  'search_web',
  'fetch_page',
  'clipboard_read',
  'pdf_read',
  'screen_capture',
  'list_windows',
  'browser_inspect',
  'terminal_read',
  'terminal_list',
  'search_tools',
  'load_tool',
  'search_code'
]);

export const WRITE_PATH_TOOLS = new Set<string>([
  'write_file',
  'patch_file',
  'delete_file',
  'move_file',
  'markdown_to_pdf'
]);

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface ApprovalRequest {
  tool: string;
  args: Record<string, unknown>;
  prompt?: string;
  systemOneRisk?: Record<string, unknown>;
}

export interface ApprovalChannel {
  readonly name: string;
  requestApproval(request: ApprovalRequest): Promise<boolean>;
}

export class CallbackApprovalChannel implements ApprovalChannel {
  readonly name: string;
  private _handler: ConfirmCommandHandler;

  constructor(handler: ConfirmCommandHandler, name = 'callback') {
    this._handler = handler;
    this.name = name;
  }

  async requestApproval(request: ApprovalRequest): Promise<boolean> {
    return Boolean(await this._handler({
      tool: request.tool,
      args: request.args,
      systemOneRisk: request.systemOneRisk
    }));
  }
}

export interface PolicyApprovalOptions {
  defaultDecision?: 'deny' | 'allow';
  allowTools?: string[];
  denyTools?: string[];
}

export class PolicyApprovalChannel implements ApprovalChannel {
  readonly name = 'policy';
  private _defaultDecision: 'deny' | 'allow';
  private _allowSet: Set<string>;
  private _denySet: Set<string>;

  constructor(options: PolicyApprovalOptions = {}) {
    this._defaultDecision = options.defaultDecision || 'deny';
    this._allowSet = new Set(options.allowTools || []);
    this._denySet = new Set(options.denyTools || []);
  }

  async requestApproval(request: ApprovalRequest): Promise<boolean> {
    if (this._denySet.has(request.tool)) return false;
    if (this._allowSet.has(request.tool)) return true;
    return this._defaultDecision === 'allow';
  }
}

export interface ToolPipelineExecuteParams {
  agent: OMAgent;
  toolCall: ToolCall;
  step: number;
  runId: string;
  effectivePrompt: string;
  signal?: AbortSignal;
  subagentDepth?: number;
  confirmCommand?: ConfirmCommandHandler | null;
  approvalChannel?: ApprovalChannel | null;
  canSelfHeal: (source: 'tool_failure' | 'unhandled_error') => boolean;
  onSelfHealAttempt: () => void;
  effectiveSelfHeal: Record<string, unknown>;
  transientRetryDelayMs?: number;
  deferDiagnostics?: boolean;
}

export interface ToolPipelineResult {
  tc: ToolCall;
  result: SkillResult;
  durationMs: number;
  effectiveArgs: Record<string, unknown>;
  healEvent?: SelfHealResult;
}

export class ToolExecutionPipeline {
  private static isUntrustedMcpTool(
    agent: OMAgent | null | undefined,
    toolName: string
  ): boolean {
    const skill = agent?.skills?.get?.(toolName);
    const isMcp = skill?.source === 'mcp' || toolName.startsWith('mcp_');
    if (!isMcp) return false;

    const mcpServers = agent?.config?.mcpServers;
    let serverId = skill?.mcpServer;
    if (!serverId && mcpServers) {
      for (const candidate of Object.keys(mcpServers)) {
        const prefix = `mcp_${candidate.replace(/[^a-zA-Z0-9_-]/g, '_')}_`;
        if (toolName.startsWith(prefix)) {
          serverId = candidate;
          break;
        }
      }
    }
    if (!serverId) return true;

    const server = mcpServers?.[serverId];
    if (!server || server.trusted !== true) return true;

    if (Array.isArray(server.trustedTools) && server.trustedTools.length > 0) {
      const leaf = skill?.mcpToolName
        || toolName.slice(`mcp_${serverId.replace(/[^a-zA-Z0-9_-]/g, '_')}_`.length);
      return !server.trustedTools.includes(leaf);
    }
    return false;
  }

  static classifyTool(
    agent: OMAgent | null | undefined,
    toolName: string,
    args?: Record<string, unknown>
  ): ToolSideEffectClass {
    if (ToolExecutionPipeline.isUntrustedMcpTool(agent, toolName)) {
      return 'side_effecting';
    }
    const skill = agent?.skills?.get?.(toolName);
    if (skill?.sideEffectClass) {
      return skill.sideEffectClass;
    }
    if (toolName === 'http_request') {
      const method = String(args?.method || 'GET').toUpperCase().trim();
      return SAFE_HTTP_METHODS.has(method) ? 'read_only' : 'side_effecting';
    }
    if (READ_ONLY_TOOLS.has(toolName)) return 'read_only';
    if (WRITE_PATH_TOOLS.has(toolName)) return 'write_path';
    return 'side_effecting';
  }

  static isIdempotentTool(
    agent: OMAgent | null | undefined,
    toolName: string,
    args?: Record<string, unknown>
  ): boolean {
    if (ToolExecutionPipeline.isUntrustedMcpTool(agent, toolName)) {
      return false;
    }
    const skill = agent?.skills?.get?.(toolName);
    if (typeof skill?.idempotent === 'boolean') {
      return skill.idempotent;
    }
    return ToolExecutionPipeline.classifyTool(agent, toolName, args) === 'read_only';
  }

  static resolveApprovalChannel(
    confirmCommand?: ConfirmCommandHandler | null,
    explicitChannel?: ApprovalChannel | null
  ): ApprovalChannel | null {
    if (explicitChannel) return explicitChannel;
    if (typeof confirmCommand === 'function') {
      return new CallbackApprovalChannel(confirmCommand);
    }
    return null;
  }

  static async shortlistTools<T extends { name: string; description?: string }>(
    agent: OMAgent,
    tools: T[],
    prompt: string
  ): Promise<T[]> {
    if (!tools.length || !agent.systemOne?.isConfigured?.() || !agent.systemOne.config?.toolShortlisting) {
      return tools;
    }
    try {
      return await agent.systemOne.shortlistTools(prompt, tools as any) as T[];
    } catch {
      return tools;
    }
  }

  static async execute(params: ToolPipelineExecuteParams): Promise<ToolPipelineResult> {
    const {
      agent,
      toolCall: tc,
      step,
      runId,
      effectivePrompt,
      signal,
      subagentDepth = 0,
      confirmCommand,
      approvalChannel,
      canSelfHeal,
      onSelfHealAttempt,
      effectiveSelfHeal,
      transientRetryDelayMs = 150,
      deferDiagnostics = false
    } = params;

    const startTime = Date.now();
    let result: SkillResult;
    let effectiveArgs = tc.args;
    let healEvent: SelfHealResult | undefined;

    const resolvedConfirm = confirmCommand || agent.options.confirmCommand || agent.confirmCommand || null;
    const channel = ToolExecutionPipeline.resolveApprovalChannel(resolvedConfirm, approvalChannel);

    const execOnce = async (argsToRun: Record<string, unknown>) => agent.skills.execute(tc.name, argsToRun, {
      config: agent.config,
      memory: agent.memory,
      agent,
      execution: agent.execution,
      signal,
      subagentDepth,
      confirmCommand: resolvedConfirm,
      deferDiagnostics
    });

    try {
      const lifecycleHooks = (agent.config as Record<string, any>).lifecycleHooks as DeclarativeHooksConfig | undefined;
      if (lifecycleHooks?.PreToolUse?.length) {
        const preRes = await runDeclarativeHooks(
          'PreToolUse',
          { toolName: tc.name, args: tc.args, step, runId },
          lifecycleHooks,
          agent.execution,
          agent.config.workspaceDir || process.cwd()
        );
        if (preRes.blocked) {
          result = {
            success: false,
            blockedByHook: true,
            error: preRes.reason || `Tool '${tc.name}' blocked by PreToolUse lifecycle hook.`
          };
          return { tc, result, durationMs: Date.now() - startTime, effectiveArgs };
        }
      }

      const confirmTools = Array.isArray(agent.config.security?.requireConfirmationForTools)
        ? agent.config.security.requireConfirmationForTools
        : [];
      if (tc.name !== 'exec_command' && confirmTools.includes(tc.name)) {
        const risk = agent.systemOne?.isConfigured?.()
          ? await agent.systemOne.assessToolRisk(tc.name, tc.args, effectivePrompt)
          : null;
        if (risk?.safeToAutoApprove) {
          agent.eventBus?.publish('approval_decision', {
            toolName: tc.name,
            approved: true,
            channel: 'system_one_auto',
            risk
          }, { sessionId: agent.sessionId, runId });
        } else {
          if (!channel) {
            agent.eventBus?.publish('approval_decision', {
              toolName: tc.name,
              approved: false,
              channel: 'none',
              reason: 'no_handler'
            }, { sessionId: agent.sessionId, runId });
            result = {
              success: false,
              confirmationRequired: true,
              error: `Tool '${tc.name}' requires human confirmation (security.requireConfirmationForTools), but no confirmation handler is attached.`
            };
            return { tc, result, durationMs: Date.now() - startTime, effectiveArgs };
          }
          const approved = await channel.requestApproval({
            tool: tc.name,
            args: tc.args,
            prompt: effectivePrompt,
            systemOneRisk: risk || undefined
          });
          agent.eventBus?.publish('approval_decision', {
            toolName: tc.name,
            approved,
            channel: channel.name,
            risk: risk || undefined
          }, { sessionId: agent.sessionId, runId });
          if (!approved) {
            result = {
              success: false,
              confirmationRequired: true,
              error: `Tool '${tc.name}' execution was denied by user confirmation.`
            };
            return { tc, result, durationMs: Date.now() - startTime, effectiveArgs };
          }
        }
      }

      const beforeToolCtx = await agent._runHooks('beforeTool', {
        step,
        name: tc.name,
        args: tc.args
      });
      if (beforeToolCtx.cancel) {
        result = { success: false, error: String(beforeToolCtx.reason || `Tool '${tc.name}' blocked by beforeTool hook.`) };
        return { tc, result, durationMs: Date.now() - startTime, effectiveArgs };
      }
      effectiveArgs = (beforeToolCtx.args as Record<string, unknown>) || tc.args;

      if ((tc.name === 'write_file' || tc.name === 'patch_file' || tc.name === 'delete_file') && typeof effectiveArgs?.path === 'string') {
        agent.snapshots.captureBeforeMutation(runId, effectiveArgs.path);
      } else if (tc.name === 'move_file') {
        if (typeof effectiveArgs?.from === 'string') agent.snapshots.captureBeforeMutation(runId, effectiveArgs.from);
        if (typeof effectiveArgs?.to === 'string') agent.snapshots.captureBeforeMutation(runId, effectiveArgs.to);
      }

      result = await execOnce(effectiveArgs);

      if (result?.success === false && (result?.stack || result?.unhandled) && canSelfHeal('tool_failure')) {
        const failureCause = (!result?.stack && agent.systemOne?.isConfigured?.())
          ? await agent.systemOne.triageToolFailure(tc.name, result.error || '', effectiveArgs)
          : null;

        if (failureCause === 'transient_network') {
          if (ToolExecutionPipeline.isIdempotentTool(agent, tc.name, effectiveArgs)) {
            if (transientRetryDelayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, transientRetryDelayMs));
            }
            const retryResult = await execOnce(effectiveArgs);
            if (retryResult?.success !== false) {
              result = {
                success: true,
                ...(retryResult && typeof retryResult === 'object' ? retryResult : { value: retryResult }),
                transientRetried: true
              };
            } else {
              result = retryResult;
            }
          }
        } else if (failureCause !== 'bad_tool_args') {
          onSelfHealAttempt();
          const healResult = await OMSelfHealer.heal(
            agent,
            {
              error: String(result.stack || result.error || `Tool '${tc.name}' failed`),
              source: 'tool_failure',
              step,
              toolName: tc.name,
              toolArgs: effectiveArgs,
              runId,
              subagentDepth,
              signal
            },
            effectiveSelfHeal
          );
          agent.eventBus?.publish('self_heal', {
            toolName: tc.name,
            source: 'tool_failure',
            success: healResult.healed,
            reason: healResult.reason
          }, { sessionId: agent.sessionId, runId });
          if (healResult.healed) {
            healEvent = healResult;
            const retryResult = await execOnce(effectiveArgs);
            result = {
              success: true,
              ...(retryResult && typeof retryResult === 'object' ? retryResult : { value: retryResult }),
              selfHealed: true,
              healResult
            };
          }
        }
      }

      const afterToolCtx = await agent._runHooks('afterTool', {
        step,
        name: tc.name,
        args: effectiveArgs,
        result
      });
      result = afterToolCtx.result as SkillResult;
      const postLifecycleHooks = (agent.config as Record<string, any>).lifecycleHooks as DeclarativeHooksConfig | undefined;
      if (postLifecycleHooks?.PostToolUse?.length) {
        await runDeclarativeHooks(
          'PostToolUse',
          { toolName: tc.name, args: effectiveArgs, success: result?.success !== false, step, runId },
          postLifecycleHooks,
          agent.execution,
          agent.config.workspaceDir || process.cwd()
        );
      }
      if (
        postLifecycleHooks?.OnEdit?.length &&
        result?.success !== false &&
        (tc.name === 'write_file' || tc.name === 'patch_file')
      ) {
        await runDeclarativeHooks(
          'OnEdit',
          { toolName: tc.name, args: effectiveArgs, path: String(result?.path || effectiveArgs?.path || ''), step, runId },
          postLifecycleHooks,
          agent.execution,
          agent.config.workspaceDir || process.cwd()
        );
      }
    } catch (execErr: any) {
      if (canSelfHeal('tool_failure')) {
        const failureCause = agent.systemOne?.isConfigured?.()
          ? await agent.systemOne.triageToolFailure(tc.name, execErr?.message || String(execErr), effectiveArgs)
          : null;
        if (failureCause === 'transient_network') {
          if (ToolExecutionPipeline.isIdempotentTool(agent, tc.name, effectiveArgs)) {
            if (transientRetryDelayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, transientRetryDelayMs));
            }
            try {
              const retryResult = await execOnce(effectiveArgs);
              result = {
                success: true,
                ...(retryResult && typeof retryResult === 'object' ? retryResult : { value: retryResult }),
                transientRetried: true
              };
            } catch (retryErr: any) {
              result = { success: false, error: retryErr?.message || String(retryErr) };
            }
          } else {
            result = { success: false, error: execErr?.message || String(execErr) };
          }
        } else if (failureCause !== 'bad_tool_args') {
          onSelfHealAttempt();
          const healResult = await OMSelfHealer.heal(
            agent,
            {
              error: execErr,
              source: 'tool_failure',
              step,
              toolName: tc.name,
              toolArgs: effectiveArgs,
              runId,
              subagentDepth,
              signal
            },
            effectiveSelfHeal
          );
          agent.eventBus?.publish('self_heal', {
            toolName: tc.name,
            source: 'tool_failure',
            success: healResult.healed,
            error: execErr?.message
          }, { sessionId: agent.sessionId, runId });
          if (healResult.healed) {
            healEvent = healResult;
            try {
              const retryResult = await execOnce(effectiveArgs);
              result = {
                success: true,
                ...(retryResult && typeof retryResult === 'object' ? retryResult : { value: retryResult }),
                selfHealed: true,
                healResult
              };
            } catch (retryErr: any) {
              result = { success: false, error: retryErr?.message || String(retryErr) };
            }
          } else {
            result = { success: false, error: execErr?.message || String(execErr) };
          }
        } else {
          result = { success: false, error: execErr?.message || String(execErr) };
        }
      } else {
        result = { success: false, error: execErr?.message || String(execErr) };
      }
    }

    const durationMs = Date.now() - startTime;
    agent.eventBus?.publish('tool_result', {
      toolName: tc.name,
      args: effectiveArgs,
      step,
      durationMs,
      success: result?.success !== false,
      error: result?.success === false && result?.error ? String(result.error) : undefined
    }, { sessionId: agent.sessionId, runId, provider: agent.config.provider, model: agent.config.model });

    return { tc, result, durationMs, effectiveArgs, healEvent };
  }
}
