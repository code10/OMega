import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createLogger } from '../utils/logger.js';

const log = createLogger('AgentCheckpoint');

export type CheckpointStatus = 'running' | 'completed' | 'failed' | 'aborted' | 'paused';

export interface CheckpointBudgets {
  maxTokens?: number;
  maxDurationMs?: number;
  maxConsecutiveErrors?: number;
}

export interface WorkspaceStateSnapshot {
  head: string | null;
  dirtyHash: string | null;
  isGitRepo: boolean;
}

export interface CheckpointRecord {
  sessionId: string;
  runId: string;
  pid: number | null;
  status: CheckpointStatus;
  prompt: string;
  systemPrompt?: string;
  provider: string;
  model: string;
  workspaceDir: string;
  workspaceMode?: 'shared' | 'worktree';
  swarmId?: string | null;
  parentSessionId?: string | null;
  currentStep: number;
  maxSteps: number;
  pendingStep?: number | null;
  snapshotRunId?: string | null;
  workspaceHead?: string | null;
  workspaceDirtyHash?: string | null;
  pauseReason?: string | null;
  budgets?: CheckpointBudgets;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  history: Array<Record<string, any>>;
  steps: Array<Record<string, any>>;
  answers: Array<Record<string, any>>;
  logFile?: string | null;
  error?: string | null;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string | null;
  pidAlive?: boolean;
  recoverable?: boolean;
}

/**
 * Capture a lightweight git HEAD + working-tree digest for stale-world detection on resume.
 */
export function captureWorkspaceState(workspaceDir: string): WorkspaceStateSnapshot {
  const cwd = path.resolve(workspaceDir || process.cwd());
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    const porcelain = execFileSync('git', ['status', '--porcelain'], {
      cwd,
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const dirtyHash = crypto.createHash('sha256').update(porcelain).digest('hex').slice(0, 12);
    return { head: head || null, dirtyHash, isGitRepo: true };
  } catch {
    return { head: null, dirtyHash: null, isGitRepo: false };
  }
}

/**
 * Compare current workspace git state against a previously checkpointed state.
 */
export function detectWorkspaceDrift(
  workspaceDir: string,
  prevHead?: string | null,
  prevDirtyHash?: string | null
): { drifted: boolean; summary: string; current: WorkspaceStateSnapshot } {
  const current = captureWorkspaceState(workspaceDir);
  if (!current.isGitRepo || (!prevHead && !prevDirtyHash)) {
    return { drifted: false, summary: '', current };
  }
  const reasons: string[] = [];
  if (prevHead && current.head && prevHead !== current.head) {
    reasons.push(`HEAD changed (${prevHead.slice(0, 7)} -> ${current.head.slice(0, 7)})`);
  }
  if (prevDirtyHash && current.dirtyHash && prevDirtyHash !== current.dirtyHash) {
    reasons.push('working tree files modified');
  }
  return {
    drifted: reasons.length > 0,
    summary: reasons.join('; '),
    current
  };
}

function getCheckpointsDir(memoryDir: string): string {
  return path.join(path.resolve(memoryDir), 'checkpoints');
}

function sanitizeSessionId(sessionId: string): string {
  return String(sessionId || 'session').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function getCheckpointPath(memoryDir: string, sessionId: string): string {
  return path.join(getCheckpointsDir(memoryDir), `${sanitizeSessionId(sessionId)}.json`);
}

function getPendingStepPath(memoryDir: string, sessionId: string): string {
  return path.join(getCheckpointsDir(memoryDir), `${sanitizeSessionId(sessionId)}.pending`);
}

/**
 * Lightweight pre-tool crash marker (~24 bytes) to avoid serializing full history twice per step.
 */
export function markPendingStep(memoryDir: string, sessionId: string, pendingStep: number): void {
  try {
    const dir = getCheckpointsDir(memoryDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(getPendingStepPath(memoryDir, sessionId), JSON.stringify({ pendingStep }), 'utf8');
  } catch {
    // Non-fatal
  }
}

function clearPendingStep(memoryDir: string, sessionId: string): void {
  try {
    const p = getPendingStepPath(memoryDir, sessionId);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {
    // Non-fatal
  }
}

function readPendingStepSidecar(memoryDir: string, sessionId: string): number | null {
  try {
    const p = getPendingStepPath(memoryDir, sessionId);
    if (!fs.existsSync(p)) return null;
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return typeof parsed?.pendingStep === 'number' ? parsed.pendingStep : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means the process exists but we lack permission; ESRCH means it does not exist
    return err?.code === 'EPERM';
  }
}

export function saveCheckpoint(memoryDir: string, record: CheckpointRecord): string {
  const dir = getCheckpointsDir(memoryDir);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = getCheckpointPath(memoryDir, record.sessionId);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  const payload = {
    ...record,
    updatedAt: new Date().toISOString()
  };
  const serialized = JSON.stringify(payload);
  fs.writeFileSync(tmpPath, serialized, 'utf8');
  let renamed = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      renamed = true;
      break;
    } catch (err: any) {
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES') {
        try { fs.unlinkSync(tmpPath); } catch (_) {}
        throw err;
      }
      // Brief busy-wait fallback for Windows file lock contention with concurrent readers
      const waitUntil = Date.now() + 15 * (attempt + 1);
      while (Date.now() < waitUntil) { /* spin */ }
    }
  }
  if (!renamed) {
    fs.writeFileSync(filePath, serialized, 'utf8');
    try { fs.unlinkSync(tmpPath); } catch (_) {}
  }
  if (payload.pendingStep === null || payload.pendingStep === undefined) {
    clearPendingStep(memoryDir, record.sessionId);
  }
  return filePath;
}

export function loadCheckpoint(memoryDir: string, sessionId: string): CheckpointRecord | null {
  const filePath = getCheckpointPath(memoryDir, sessionId);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as CheckpointRecord;
    const sidecarPending = readPendingStepSidecar(memoryDir, sessionId);
    const pendingStep = typeof sidecarPending === 'number' ? sidecarPending : raw.pendingStep;
    const alive = raw.status === 'running' ? isPidAlive(raw.pid) : false;
    return {
      ...raw,
      ...(pendingStep !== undefined ? { pendingStep } : {}),
      pidAlive: alive,
      recoverable: raw.status !== 'completed' && !alive
    };
  } catch (err: any) {
    log.warn(`Failed to load checkpoint ${sessionId}: ${err.message}`);
    return null;
  }
}
