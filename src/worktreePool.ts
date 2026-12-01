import path from 'node:path';
import type { OMGitManager } from './git.js';
import { createLogger } from './utils/logger.js';

const log = createLogger('WorktreePool');

export interface WorktreeLease {
  leaseId: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  reused: boolean;
}

export interface WorktreePoolOptions {
  maxWarm?: number;
  worktreeBaseDir?: string;
}

export interface WorktreePoolStats {
  warmCount: number;
  activeLeases: number;
  maxWarm: number;
  totalAcquires: number;
  warmReuses: number;
}

export class WorktreePool {
  private _git: OMGitManager;
  private _maxWarm: number;
  private _worktreeBaseDir: string;
  private _warm: Array<{ worktreePath: string; branch: string }>;
  private _active: Map<string, WorktreeLease>;
  private _totalAcquires = 0;
  private _warmReuses = 0;

  constructor(git: OMGitManager, options: WorktreePoolOptions = {}) {
    this._git = git;
    this._maxWarm = Math.max(0, Number(options.maxWarm ?? 0));
    this._worktreeBaseDir = options.worktreeBaseDir || '.om-worktrees';
    this._warm = [];
    this._active = new Map();
  }

  isAvailable(): boolean {
    return Boolean(this._git?.isGitRepo?.());
  }

  acquire(runId: string, options: { branchPrefix?: string } = {}): WorktreeLease {
    this._totalAcquires++;
    const baseBranch = this._git.getCurrentBranch();
    const branchPrefix = options.branchPrefix || 'om-wt-';
    const targetBranch = `${branchPrefix}${runId}`;

    while (this._warm.length > 0) {
      const candidate = this._warm.pop()!;
      try {
        this._git._exec(['reset', '--hard', 'HEAD'], candidate.worktreePath);
        this._git._exec(['clean', '-fd'], candidate.worktreePath);
        this._git._exec(['checkout', '-B', targetBranch, baseBranch], candidate.worktreePath);
        const lease: WorktreeLease = {
          leaseId: runId,
          worktreePath: candidate.worktreePath,
          branch: targetBranch,
          baseBranch,
          reused: true
        };
        this._active.set(runId, lease);
        this._warmReuses++;
        return lease;
      } catch (err: any) {
        log.debug(`Warm worktree reuse failed, discarding ${candidate.worktreePath}: ${err?.message || err}`);
        try {
          this._git.discardWorktree(candidate.worktreePath, candidate.branch);
        } catch {
          // ignore cleanup failure
        }
      }
    }

    const relPath = path.join(this._worktreeBaseDir, runId);
    const wt = this._git.createWorktree(relPath, targetBranch);
    const lease: WorktreeLease = {
      leaseId: runId,
      worktreePath: wt.worktreePath,
      branch: wt.branch,
      baseBranch,
      reused: false
    };
    this._active.set(runId, lease);
    return lease;
  }

  release(lease: WorktreeLease, mode: 'discard' | 'merge' | 'keep' = 'discard'): void {
    this._active.delete(lease.leaseId);

    if (mode === 'keep') {
      return;
    }

    if (mode === 'merge') {
      this._git.mergeWorktree(lease.worktreePath, lease.branch);
      return;
    }

    if (this._warm.length < this._maxWarm) {
      try {
        this._git._exec(['reset', '--hard', 'HEAD'], lease.worktreePath);
        this._git._exec(['clean', '-fd'], lease.worktreePath);
        this._warm.push({ worktreePath: lease.worktreePath, branch: lease.branch });
        return;
      } catch (err: any) {
        log.debug(`Failed to recycle worktree into warm pool: ${err?.message || err}`);
      }
    }

    this._git.discardWorktree(lease.worktreePath, lease.branch);
  }

  drain(): void {
    while (this._warm.length > 0) {
      const item = this._warm.pop()!;
      try {
        this._git.discardWorktree(item.worktreePath, item.branch);
      } catch {
        // ignore cleanup errors on shutdown
      }
    }
  }

  getStats(): WorktreePoolStats {
    return {
      warmCount: this._warm.length,
      activeLeases: this._active.size,
      maxWarm: this._maxWarm,
      totalAcquires: this._totalAcquires,
      warmReuses: this._warmReuses
    };
  }
}
