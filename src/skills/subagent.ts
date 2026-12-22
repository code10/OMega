import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { SkillContext, SkillDefinition } from '../types.js';

export interface ManagedSubagentRecord {
  id: string;
  ownerSessionId?: string;
  role: string;
  task: string;
  provider: string;
  model: string;
  status: 'running' | 'completed' | 'failed';
  startedAt: string;
  finishedAt?: string;
  worktreePath?: string | null;
  branch?: string | null;
  child: any;
  promise: Promise<any>;
  result?: any;
  error?: string;
  messages: Array<{ from: string; text: string; at: string }>;
}

export const activeSubagents = new Map<string, ManagedSubagentRecord>();

/**
 * Sub-agent delegation skill: allows spawning an isolated child OMAgent
 * (synchronously or asynchronously in the background) with optional per-worker
 * provider/model pinning, live message steering, and git worktree merge.
 */
export const subagentSkills: SkillDefinition[] = [
  {
    name: 'spawn_subagent',
    description: 'Spawn an isolated child agent with its own conversation history to complete a focused sub-task (synchronously or async in the background) with optional provider/model pinning and git worktree isolation.',
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'Clear, self-contained task prompt for the sub-agent'
        },
        role: {
          type: 'string',
          description: 'Optional role label (e.g. "researcher", "coder", "tester", "reviewer")'
        },
        provider: {
          type: 'string',
          description: 'Optional provider override for this worker (defaults to parent provider)'
        },
        model: {
          type: 'string',
          description: 'Optional model override for this worker (defaults to parent model)'
        },
        async: {
          type: 'boolean',
          description: 'When true, launches the subagent in the background and returns subagentId immediately; collect results with await_subagents'
        },
        maxSteps: {
          type: 'number',
          description: 'Maximum ReAct steps for the sub-agent (default: 6, max: 20)'
        },
        allowedTools: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional allowlist of tool names the sub-agent may use (e.g. ["read_file", "search_files"]). Omit to inherit safe tools.'
        },
        isolateWorkspace: {
          type: 'boolean',
          description: 'When true, runs the sub-agent inside an isolated temporary workspace copy.'
        },
        gitWorktree: {
          type: 'boolean',
          description: 'When true and workspace is a git repo, runs the sub-agent inside an isolated git worktree.'
        },
        keepWorktree: {
          type: 'boolean',
          description: 'Keep the git worktree after completion so it can be reviewed and merged via merge_subagent_worktree.'
        }
      },
      required: ['task']
    },
    execute: async ({
      task,
      role = 'worker',
      provider: providerOverride,
      model: modelOverride,
      async: runAsync = false,
      maxSteps = 6,
      allowedTools,
      isolateWorkspace = false,
      gitWorktree = false,
      keepWorktree = false
    }: Record<string, any>, context: SkillContext = {}) => {
      const parentAgent = context.agent;
      if (!parentAgent) {
        return { success: false, error: 'spawn_subagent requires an active parent OMAgent in context' };
      }

      // Prevent unbounded recursive subagent spawning
      const depth = (context.subagentDepth || 0) + 1;
      if (depth > 2) {
        return { success: false, error: 'Maximum sub-agent nesting depth (2) reached' };
      }

      const AgentClass = parentAgent.constructor;
      const safeSteps = Math.min(Math.max(1, Number(maxSteps) || 6), 20);
      const subagentId = `${parentAgent.sessionId}_sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;

      let targetWorkspace = parentAgent.config.workspaceDir;
      let tempWorkspace: string | null = null;
      let worktreePath: string | null = null;
      let worktreeBranch: string | null = null;
      if (gitWorktree && parentAgent.git?.isGitRepo?.()) {
        worktreePath = path.join(os.tmpdir(), `omega-wt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`);
        worktreeBranch = `om-sub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 4)}`;
        const wt = parentAgent.git.createWorktree(worktreePath, worktreeBranch);
        targetWorkspace = wt.worktreePath;
        worktreeBranch = wt.branch || worktreeBranch;
      } else if (isolateWorkspace && targetWorkspace && fs.existsSync(targetWorkspace)) {
        tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'omega-subagent-'));
        fs.cpSync(targetWorkspace, tempWorkspace, {
          recursive: true,
          filter: (src) => {
            const base = path.basename(src);
            return base !== 'node_modules' && base !== '.git' && base !== '.om_snapshots' && base !== 'memory';
          }
        });
        targetWorkspace = tempWorkspace;
      }

      const useProvider = providerOverride || parentAgent.config.provider;
      const useModel = modelOverride || parentAgent.config.model;
      const reuseParentProvider = !providerOverride && !modelOverride;

      const child = new (AgentClass as new (options?: Record<string, any>) => any)({
        ...parentAgent.options,
        provider: useProvider,
        model: useModel,
        ...(reuseParentProvider ? { providerInstance: parentAgent.provider } : {}),
        maxSteps: safeSteps,
        memoryDir: parentAgent.config.memoryDir,
        workspaceDir: targetWorkspace,
        skillsDir: parentAgent.config.skillsDir,
        sessionId: subagentId
      });

      // Forward child telemetry to parent's activity stream for live dashboard visibility
      const forward = (eventType: string) => (payload: Record<string, any>) => {
        const enriched = { subagentId, role, depth, eventType, ...payload };
        parentAgent.emit?.('subagent_activity', enriched);
        parentAgent._recordActivity?.(`subagent_${eventType}`, enriched);
      };
      const onThought = forward('thought');
      const onToolStart = forward('tool_start');
      const onToolEnd = forward('tool_end');
      const onError = forward('error');
      child.on('thought', onThought);
      child.on('tool_start', onToolStart);
      child.on('tool_end', onToolEnd);
      child.on('error', onError);

      // Give child a per-agent filtered view of the registry without mutating shared runtime.skills
      const allowSet = Array.isArray(allowedTools) && allowedTools.length > 0 ? new Set(allowedTools) : null;
      child.skills = parentAgent.skills.createFilteredView((skill: any) => {
        if (skill.name === 'spawn_subagent' && depth >= 2) return false;
        if (allowSet && !allowSet.has(skill.name)) return false;
        return true;
      });
      child._toolsCache?.clear();

      const shouldKeepWorktree = Boolean(keepWorktree || (runAsync && gitWorktree));

      const runChild = async () => {
        try {
          const res = await child.run(task, { maxSteps: safeSteps, subagentDepth: depth, signal: context.signal });
          const payload = {
            success: Boolean(res.success),
            subagentId,
            role,
            provider: useProvider,
            model: useModel,
            isolatedWorkspace: Boolean(tempWorkspace || worktreePath),
            gitWorktree: Boolean(worktreePath),
            ...(worktreePath && shouldKeepWorktree ? { worktreePath, branch: worktreeBranch } : {}),
            answer: res.content,
            stepsTaken: res.steps?.length || 0,
            usage: res.usage
          };
          const rec = activeSubagents.get(subagentId);
          if (rec) {
            rec.status = res.success ? 'completed' : 'failed';
            rec.finishedAt = new Date().toISOString();
            rec.result = payload;
          }
          parentAgent.emit?.('subagent_done', payload);
          return payload;
        } catch (err: any) {
          const rec = activeSubagents.get(subagentId);
          if (rec) {
            rec.status = 'failed';
            rec.finishedAt = new Date().toISOString();
            rec.error = err?.message || String(err);
          }
          throw err;
        } finally {
          child.off('thought', onThought);
          child.off('tool_start', onToolStart);
          child.off('tool_end', onToolEnd);
          child.off('error', onError);
          if (!runAsync) {
            await child.close?.();
          }
          if (worktreePath && !shouldKeepWorktree) {
            try {
              parentAgent.git?.removeWorktree?.(worktreePath, true);
            } catch (_) {
              // ignore cleanup errors
            }
          }
          if (tempWorkspace) {
            try {
              fs.rmSync(tempWorkspace, { recursive: true, force: true });
            } catch (_) {
              // ignore cleanup errors
            }
          }
        }
      };

      if (runAsync) {
        const promise = runChild().catch((err: any) => ({
          success: false,
          subagentId,
          role,
          error: err?.message || String(err)
        }));
        activeSubagents.set(subagentId, {
          id: subagentId,
          ownerSessionId: parentAgent.sessionId,
          role,
          task,
          provider: useProvider,
          model: useModel,
          status: 'running',
          startedAt: new Date().toISOString(),
          worktreePath,
          branch: worktreeBranch,
          child,
          promise,
          messages: []
        });
        return {
          success: true,
          async: true,
          subagentId,
          role,
          provider: useProvider,
          model: useModel,
          status: 'running',
          ...(worktreePath ? { worktreePath, branch: worktreeBranch } : {}),
          message: `Subagent '${subagentId}' (${role}) launched in background. Use await_subagents or message_subagent to interact.`
        };
      }

      return runChild();
    }
  },
  {
    name: 'message_subagent',
    description: 'Send a live steering message to a running background subagent, or continue a completed subagent with a follow-up prompt.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string', description: 'ID returned by spawn_subagent(async: true)' },
        message: { type: 'string', description: 'Directive or follow-up message to deliver to the subagent' }
      },
      required: ['subagentId', 'message']
    },
    execute: async ({ subagentId, message }: Record<string, any>) => {
      const rec = activeSubagents.get(subagentId);
      if (!rec) {
        return { success: false, error: `Unknown subagentId: ${subagentId}` };
      }
      rec.messages.push({ from: 'parent', text: message, at: new Date().toISOString() });
      if (rec.status === 'running') {
        if (typeof rec.child?.steer === 'function') {
          rec.child.steer(message);
        } else if (Array.isArray(rec.child?._steeringQueue)) {
          rec.child._steeringQueue.push(message);
        }
        return { success: true, subagentId, status: 'running', delivered: 'live_steering' };
      }
      // Continue completed subagent in its existing conversation context
      rec.status = 'running';
      rec.promise = rec.child.run(message, { maxSteps: 8 }).then((res: any) => {
        rec.status = res.success ? 'completed' : 'failed';
        rec.finishedAt = new Date().toISOString();
        rec.result = { success: Boolean(res.success), subagentId, role: rec.role, answer: res.content, usage: res.usage };
        return rec.result;
      }).catch((err: any) => {
        rec.status = 'failed';
        rec.error = err?.message || String(err);
        return { success: false, subagentId, error: rec.error };
      });
      return { success: true, subagentId, status: 'running', delivered: 'resumed_turn' };
    }
  },
  {
    name: 'await_subagents',
    description: 'Wait for one or more background subagents to complete and collect their results in parallel.',
    parameters: {
      type: 'object',
      properties: {
        subagentIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of subagent IDs to await (omit to await all running subagents)'
        },
        closeAfter: {
          type: 'boolean',
          description: 'Close child agent handles after collecting results (default: true)'
        }
      }
    },
    execute: async ({ subagentIds, closeAfter = true }: { subagentIds?: string[]; closeAfter?: boolean }, context: SkillContext = {}) => {
      const callerSessionId = context.agent?.sessionId;
      const targets = Array.isArray(subagentIds) && subagentIds.length > 0
        ? subagentIds.map((id) => activeSubagents.get(id)).filter((r): r is ManagedSubagentRecord => Boolean(r))
        : Array.from(activeSubagents.values()).filter(
            (r) => !callerSessionId || !r.ownerSessionId || r.ownerSessionId === callerSessionId
          );
      if (targets.length === 0) {
        return { success: true, results: [], message: 'No matching background subagents.' };
      }
      const results = await Promise.all(targets.map((r) => r.promise));
      if (closeAfter) {
        for (const r of targets) {
          await r.child?.close?.().catch(() => {});
          if (!r.worktreePath) {
            activeSubagents.delete(r.id);
          }
        }
      }
      return {
        success: results.every((r) => r?.success !== false),
        count: results.length,
        results
      };
    }
  },
  {
    name: 'merge_subagent_worktree',
    description: 'Merge a completed subagent git worktree branch back into the parent repository with conflict detection and optional cleanup.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string', description: 'ID of the subagent whose worktree branch should be merged' },
        cleanup: { type: 'boolean', description: 'Remove worktree and temporary branch after a clean merge (default: true)' }
      },
      required: ['subagentId']
    },
    execute: async ({ subagentId, cleanup = true }: Record<string, any>, context: SkillContext = {}) => {
      const rec = activeSubagents.get(subagentId);
      if (!rec || !rec.worktreePath || !rec.branch) {
        return { success: false, error: `Subagent '${subagentId}' does not have an active git worktree.` };
      }
      const repoRoot = context.config?.workspaceDir || process.cwd();
      if (rec.branch.startsWith('-') || /[\r\n\0]/.test(rec.branch)) {
        return { success: false, error: `Invalid subagent branch name: '${rec.branch}'` };
      }
      try {
        // Stage and commit any uncommitted edits inside the subagent worktree before merging (shell-free execFileSync)
        const wtStatus = execFileSync('git', ['status', '--porcelain'], { cwd: rec.worktreePath, encoding: 'utf8' }).trim();
        if (wtStatus) {
          execFileSync('git', ['add', '-A'], { cwd: rec.worktreePath, stdio: 'pipe' });
          const safeRole = String(rec.role || 'worker').replace(/[\r\n\0]+/g, ' ').slice(0, 64);
          execFileSync('git', ['commit', '-m', `OMega subagent (${safeRole}): ${subagentId}`], { cwd: rec.worktreePath, stdio: 'pipe' });
        }
        execFileSync('git', ['merge', '--no-ff', rec.branch, '-m', `Merge subagent branch ${rec.branch}`], { cwd: repoRoot, stdio: 'pipe' });
        if (cleanup) {
          try {
            context.agent?.git?.removeWorktree?.(rec.worktreePath, true);
          } catch {
            // non-fatal cleanup
          }
          rec.worktreePath = null;
          rec.branch = null;
          if (rec.status !== 'running') {
            activeSubagents.delete(subagentId);
          }
        }
        return { success: true, subagentId, merged: true, cleanedUp: cleanup };
      } catch (err: any) {
        try {
          execFileSync('git', ['merge', '--abort'], { cwd: repoRoot, stdio: 'pipe' });
        } catch {
          // ignore if no merge in progress
        }
        return {
          success: false,
          subagentId,
          merged: false,
          error: `Worktree merge failed (aborted cleanly): ${err?.stderr?.toString?.() || err?.message || String(err)}`
        };
      }
    }
  },
  {
    name: 'run_pipeline',
    description: 'Run a 3-stage role-based subagent pipeline: Researcher (read-only codebase exploration) -> Coder (isolated implementation) -> Reviewer (independent diff & test critique).',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'The engineering task to research, implement, and review' },
        researcherModel: { type: 'string', description: 'Optional fast/cheap model override for the Researcher stage' },
        coderModel: { type: 'string', description: 'Optional strong model override for the Coder stage' },
        reviewerModel: { type: 'string', description: 'Optional independent model override for the Reviewer stage' },
        gitWorktree: { type: 'boolean', description: 'Run Coder + Reviewer in an isolated git worktree (default: false)' },
        keepWorktree: { type: 'boolean', description: 'Keep the worktree on disk after pipeline finishes for manual diff/merge review (default: false)' },
        maxStepsPerStage: { type: 'number', description: 'Max ReAct steps per stage (default: 6, max: 12)' }
      },
      required: ['task']
    },
    execute: async (
      {
        task,
        researcherModel,
        coderModel,
        reviewerModel,
        gitWorktree = false,
        keepWorktree = false,
        maxStepsPerStage = 6
      }: Record<string, any>,
      context: SkillContext = {}
    ) => {
      const parentAgent = context.agent;
      if (!parentAgent) {
        return { success: false, error: 'run_pipeline requires an active parent OMAgent in context' };
      }
      const depth = (context.subagentDepth || 0) + 1;
      if (depth > 2) {
        return { success: false, error: 'Maximum sub-agent nesting depth (2) reached' };
      }

      const AgentClass = parentAgent.constructor as new (options?: Record<string, any>) => any;
      const safeSteps = Math.min(Math.max(1, Number(maxStepsPerStage) || 6), 12);
      const pipelineId = `${parentAgent.sessionId}_pipe_${Date.now().toString(36)}`;

      const RESEARCHER_TOOLS = new Set([
        'repo_map', 'read_file', 'search_files', 'list_dir', 'file_outline',
        'go_to_definition', 'find_references', 'get_diagnostics', 'git_status', 'git_diff'
      ]);
      const REVIEWER_TOOLS = new Set([
        'read_file', 'search_files', 'list_dir', 'get_diagnostics', 'get_workspace_diagnostics',
        'git_status', 'git_diff', 'exec_command'
      ]);

      let targetWorkspace = parentAgent.config.workspaceDir;
      let worktreeInfo: { worktreePath: string; branch: string } | null = null;
      if (gitWorktree && parentAgent.git?.isGitRepo?.()) {
        const wtDir = path.join(os.tmpdir(), `omega-pipe-${Date.now().toString(36)}`);
        worktreeInfo = parentAgent.git.createWorktree(wtDir, `om-pipe-${Date.now().toString(36)}`);
        targetWorkspace = worktreeInfo.worktreePath;
      }

      const runStage = async (
        role: 'researcher' | 'coder' | 'reviewer',
        stagePrompt: string,
        allowSet: Set<string> | null,
        modelOverride?: string
      ) => {
        const useModel = modelOverride || parentAgent.config.model;
        const reuseProvider = !modelOverride || modelOverride === parentAgent.config.model;
        const child = new AgentClass({
          ...parentAgent.options,
          provider: parentAgent.config.provider,
          model: useModel,
          ...(reuseProvider ? { providerInstance: parentAgent.provider } : {}),
          maxSteps: safeSteps,
          memoryDir: parentAgent.config.memoryDir,
          workspaceDir: targetWorkspace,
          skillsDir: parentAgent.config.skillsDir,
          sessionId: `${pipelineId}_${role}`,
          selfHeal: { enabled: false }
        });

        child.skills = parentAgent.skills.createFilteredView((skill: any) => {
          if (skill.name === 'spawn_subagent' || skill.name === 'run_pipeline') return false;
          if (allowSet && !allowSet.has(skill.name)) return false;
          return true;
        });
        child._toolsCache?.clear();

        parentAgent.emit?.('subagent_activity', { subagentId: `${pipelineId}_${role}`, role, eventType: 'stage_start', model: useModel });
        try {
          const res = await child.run(stagePrompt, { maxSteps: safeSteps, subagentDepth: depth, signal: context.signal });
          return {
            role,
            model: useModel,
            success: Boolean(res.success),
            answer: res.content,
            stepsTaken: res.steps?.length || 0,
            usage: res.usage
          };
        } finally {
          await child.close?.();
        }
      };

      try {
        const research = await runStage(
          'researcher',
          `[Role: Researcher (Read-Only)]\nExplore the codebase for the task below. Identify exact files, symbols, dependencies, and edge cases. Do NOT edit files.\n\nTask: ${task}`,
          RESEARCHER_TOOLS,
          researcherModel
        );

        const coder = await runStage(
          'coder',
          `[Role: Coder]\nImplement the task below using the Researcher's brief. Apply minimal, surgical edits and verify with diagnostics/tests.\n\nTask: ${task}\n\nResearcher Brief:\n${research.answer}`,
          null,
          coderModel
        );

        const reviewer = await runStage(
          'reviewer',
          `[Role: Independent Reviewer]\nInspect git_diff, diagnostics, and tests for the changes made by the Coder. Start your response with either "VERDICT: APPROVED" or "VERDICT: CHANGES_REQUESTED" followed by concise findings.\n\nTask: ${task}\n\nCoder Summary:\n${coder.answer}`,
          REVIEWER_TOOLS,
          reviewerModel
        );

        const approved = /VERDICT:\s*APPROVED/i.test(String(reviewer.answer || ''));
        return {
          success: research.success && coder.success && reviewer.success,
          pipelineId,
          approved,
          worktree: worktreeInfo && keepWorktree ? worktreeInfo : undefined,
          stages: { researcher: research, coder, reviewer }
        };
      } finally {
        if (worktreeInfo && !keepWorktree) {
          try {
            parentAgent.git?.removeWorktree?.(worktreeInfo.worktreePath, true);
          } catch {
            // ignore cleanup errors
          }
        }
      }
    }
  },
  {
    name: 'review_diff',
    description: 'Run a fresh-context, read-only adversarial diff reviewer over current git changes to catch bugs, edge cases, security issues, and missing tests before concluding.',
    parameters: {
      type: 'object',
      properties: {
        focus: { type: 'string', description: 'Optional review focus (e.g. "concurrency and error handling")' },
        reviewerProvider: { type: 'string', description: 'Optional independent provider for the reviewer' },
        reviewerModel: { type: 'string', description: 'Optional independent model for the reviewer' },
        maxSteps: { type: 'number', description: 'Max steps for reviewer (default: 4, max: 8)' }
      }
    },
    execute: async ({ focus = '', reviewerProvider, reviewerModel, maxSteps = 4 }: Record<string, any>, context: SkillContext = {}) => {
      const parentAgent = context.agent;
      if (!parentAgent) {
        return { success: false, error: 'review_diff requires an active parent OMAgent in context' };
      }
      const wsDir = parentAgent.config.workspaceDir || process.cwd();
      let diffText = '';
      try {
        diffText = execFileSync('git', ['diff', 'HEAD'], { cwd: wsDir, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }).trim();
      } catch {
        try {
          diffText = execFileSync('git', ['diff'], { cwd: wsDir, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }).trim();
        } catch {
          diffText = '';
        }
      }
      if (!diffText) {
        return { success: true, approved: true, verdict: 'APPROVED', review: 'No uncommitted git diff to review.' };
      }

      const AgentClass = parentAgent.constructor as new (options?: Record<string, any>) => any;
      const useProvider = reviewerProvider || parentAgent.config.provider;
      const useModel = reviewerModel || parentAgent.config.model;
      const reuseParent = !reviewerProvider && !reviewerModel;
      const safeSteps = Math.min(Math.max(1, Number(maxSteps) || 4), 8);
      const reviewer = new AgentClass({
        ...parentAgent.options,
        provider: useProvider,
        model: useModel,
        ...(reuseParent ? { providerInstance: parentAgent.provider } : {}),
        maxSteps: safeSteps,
        memoryDir: parentAgent.config.memoryDir,
        workspaceDir: wsDir,
        skillsDir: parentAgent.config.skillsDir,
        sessionId: `${parentAgent.sessionId}_review_${Date.now().toString(36)}`,
        selfHeal: { enabled: false }
      });

      const REVIEW_TOOLS = new Set(['read_file', 'search_files', 'list_dir', 'get_diagnostics', 'git_diff', 'git_status']);
      reviewer.skills = parentAgent.skills.createFilteredView((s: any) => REVIEW_TOOLS.has(s.name));
      reviewer._toolsCache?.clear();

      try {
        const prompt = `[Adversarial Code Review — Read-Only]\nReview the git diff below for correctness bugs, security vulnerabilities, race conditions, and missing test coverage.${focus ? `\nFocus area: ${focus}` : ''}\nStart your response with "VERDICT: APPROVED" or "VERDICT: CHANGES_REQUESTED" followed by concise, actionable findings.\n\n\`\`\`diff\n${diffText.slice(0, 24000)}\n\`\`\``;
        const res = await reviewer.run(prompt, { maxSteps: safeSteps, subagentDepth: (context.subagentDepth || 0) + 1, signal: context.signal });
        const approved = /VERDICT:\s*APPROVED/i.test(String(res.content || ''));
        return {
          success: Boolean(res.success),
          approved,
          verdict: approved ? 'APPROVED' : 'CHANGES_REQUESTED',
          provider: useProvider,
          model: useModel,
          review: res.content,
          usage: res.usage
        };
      } finally {
        await reviewer.close?.();
      }
    }
  }
];

