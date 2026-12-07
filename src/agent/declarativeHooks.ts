import os from 'node:os';
import type { ExecutionBackend } from '../types.js';
import { buildSafeChildEnv } from '../utils/redact.js';

export type LifecycleHookEvent = 'PreToolUse' | 'PostToolUse' | 'OnEdit' | 'OnStop';

export interface DeclarativeHookSpec {
  command: string;
  matcher?: string;
  blocking?: boolean;
  timeoutMs?: number;
}

export type DeclarativeHooksConfig = Partial<Record<LifecycleHookEvent, DeclarativeHookSpec[]>>;

export interface DeclarativeHookRunResult {
  blocked: boolean;
  reason?: string;
  results: Array<{ command: string; exitCode: number; stdout: string; stderr: string }>;
}

/**
 * Execute declarative shell lifecycle hooks configured in `om.config.json` (`lifecycleHooks`).
 * For `PreToolUse`, a hook exiting with code 2 (or any non-zero exit when `blocking: true`)
 * deterministically blocks the tool call and returns stderr as the reason.
 */
export async function runDeclarativeHooks(
  event: LifecycleHookEvent,
  payload: { toolName?: string; args?: Record<string, unknown>; path?: string; success?: boolean; [key: string]: unknown },
  hooksConfig: DeclarativeHooksConfig | undefined,
  execution: ExecutionBackend,
  workspaceDir = process.cwd()
): Promise<DeclarativeHookRunResult> {
  const list = hooksConfig?.[event];
  if (!Array.isArray(list) || list.length === 0) {
    return { blocked: false, results: [] };
  }

  const shell = os.platform() === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/bash';
  const results: Array<{ command: string; exitCode: number; stdout: string; stderr: string }> = [];
  const toolName = String(payload.toolName || '');
  const targetPath = String(payload.path || payload.args?.path || '');

  for (const spec of list) {
    if (!spec || typeof spec.command !== 'string' || !spec.command.trim()) continue;
    if (spec.matcher && toolName) {
      try {
        if (!new RegExp(spec.matcher, 'i').test(toolName)) continue;
      } catch {
        if (!toolName.includes(spec.matcher)) continue;
      }
    }

    const env = buildSafeChildEnv(process.env, {
      OM_HOOK_EVENT: event,
      OM_TOOL_NAME: toolName,
      OM_TOOL_PATH: targetPath,
      OM_HOOK_PAYLOAD: JSON.stringify(payload).slice(0, 8000)
    });

    const execRes = await execution.exec(spec.command, {
      cwd: workspaceDir,
      shell,
      env,
      timeoutMs: Math.max(1000, Number(spec.timeoutMs || 15000))
    });

    results.push({
      command: spec.command,
      exitCode: execRes.exitCode,
      stdout: (execRes.stdout || '').trim(),
      stderr: (execRes.stderr || '').trim()
    });

    if (event === 'PreToolUse' && (execRes.exitCode === 2 || (spec.blocking === true && execRes.exitCode !== 0))) {
      return {
        blocked: true,
        reason: (execRes.stderr || execRes.stdout || `Blocked by PreToolUse hook: ${spec.command}`).trim(),
        results
      };
    }
  }

  return { blocked: false, results };
}
