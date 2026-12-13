import { byId, escapeHtml } from './utils.js';
import { openConfirmModal } from './modals.js';

export function initTelemetry() {
  const paramActivityFeed = byId('liveActivityFeed');
  const clearActivityFeedBtn = byId<HTMLButtonElement>('clearActivityLogBtn');
  const sysSnapshotsCount = byId('sysSnapshotsCount');
  const sysWorktreesCount = byId('sysWorktreesCount');
  const workspaceCleanupStatus = byId('workspaceCleanupStatus');
  const refreshWorkspaceArtifactsBtn = byId<HTMLButtonElement>('refreshWorkspaceArtifactsBtn');
  const clearWorkspaceArtifactsBtn = byId<HTMLButtonElement>('clearWorkspaceArtifactsBtn');

  function formatActivityEntry(entry: any) {
    const time = entry.timestamp ? new Date(entry.timestamp).toLocaleTimeString([], { hour12: false }) : '';
    const type = String(entry.type || 'info');
    let summary = typeof entry.summary === 'string' && entry.summary.trim() ? entry.summary.trim() : '';

    if (!summary) {
      if (type === 'start') {
        const p = String(entry.prompt || entry.data?.prompt || '').trim();
        summary = p ? `Task started: "${p.slice(0, 80)}"` : 'Task started';
      } else if (type === 'step_start') {
        const stepNum = entry.step ?? entry.data?.step ?? 1;
        const maxVal = entry.maxSteps ?? entry.data?.maxSteps;
        const stepsLabel = maxVal && Number(maxVal) > 0 ? String(maxVal) : 'Unlimited';
        const prov = entry.provider || entry.data?.provider || '';
        const mod = entry.model || entry.data?.model || '';
        summary = `Step ${stepNum}/${stepsLabel}${prov || mod ? ` [${prov}:${mod}]` : ''}`;
      } else if (type === 'tool_start') {
        summary = `Calling tool: ${entry.name || entry.data?.name || 'tool'}`;
      } else if (type === 'tool_end') {
        const name = entry.name || entry.data?.name || 'tool';
        const ok = entry.success !== false && entry.data?.success !== false;
        const ms = entry.durationMs ?? entry.data?.durationMs ?? 0;
        summary = `Tool ${name} ${ok ? 'completed' : 'failed'} (${ms}ms)`;
      } else if (type === 'fallback') {
        summary = `Failover: ${entry.fromProvider}/${entry.fromModel} → ${entry.toProvider}/${entry.toModel}`;
      } else if (type === 'retry') {
        summary = `Retrying ${entry.provider}/${entry.model} (${entry.attempt}/${entry.maxRetries})`;
      } else if (type === 'done') {
        const steps = entry.steps ?? entry.data?.steps ?? 1;
        summary = `Completed in ${steps} step(s)`;
      } else if (type === 'error') {
        summary = `Error: ${String(entry.error || entry.data?.error || 'Unknown error').slice(0, 100)}`;
      } else if (type === 'aborted') {
        summary = `Aborted: ${entry.reason || 'Stopped by user'}`;
      } else {
        summary = JSON.stringify(entry).slice(0, 100);
      }
    }

    const safeTypeClass = type.replace(/[^a-z0-9_-]/gi, '');
    return { time, type, safeTypeClass, summary };
  }

  function appendActivityLogEntry(entry: any) {
    if (!entry || !paramActivityFeed) return;
    const { time, type, safeTypeClass, summary } = formatActivityEntry(entry);
    const empty = paramActivityFeed.querySelector('.activity-empty');
    if (empty) empty.remove();
    const row = document.createElement('div');
    row.className = 'activity-item';
    row.innerHTML = `
      <div class="activity-item-top">
        <span class="act-badge act-${escapeHtml(safeTypeClass)}">${escapeHtml(type.toUpperCase())}</span>
        <span class="activity-time">${escapeHtml(time)}</span>
      </div>
      <div class="activity-summary">${escapeHtml(summary)}</div>
    `;
    paramActivityFeed.prepend(row);
    while (paramActivityFeed.children.length > 60) {
      paramActivityFeed.lastElementChild?.remove();
    }
  }

  async function loadActivityHistory() {
    try {
      const res = await fetch('/api/activity');
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.activities) && data.activities.length > 0 && paramActivityFeed) {
        paramActivityFeed.innerHTML = '';
        data.activities.slice(-40).forEach((entry: any) => appendActivityLogEntry(entry));
      }
    } catch (_) {
      // ignore transient error
    }
  }

  if (clearActivityFeedBtn && paramActivityFeed) {
    clearActivityFeedBtn.addEventListener('click', () => {
      paramActivityFeed.innerHTML = '<div class="activity-empty">Activity cleared.</div>';
    });
  }

  async function loadWorkspaceArtifacts() {
    try {
      const res = await fetch('/api/workspace/artifacts');
      if (!res.ok) return;
      const data = await res.json();
      if (sysSnapshotsCount) sysSnapshotsCount.textContent = String(data.snapshotsCount ?? 0);
      if (sysWorktreesCount) sysWorktreesCount.textContent = String(data.worktreesCount ?? 0);
    } catch {
      // Non-fatal UI refresh failure
    }
  }

  if (refreshWorkspaceArtifactsBtn) {
    refreshWorkspaceArtifactsBtn.addEventListener('click', () => {
      void loadWorkspaceArtifacts();
    });
  }

  if (clearWorkspaceArtifactsBtn) {
    clearWorkspaceArtifactsBtn.addEventListener('click', () => {
      openConfirmModal({
        title: 'Clear snapshots & worktrees',
        lead: 'Delete all .om_snapshots and leftover .om-worktrees?',
        description: 'This permanently removes rollback snapshots, isolated task worktree folders, and orphaned om-wt-run_* branches. Your main branch is untouched.',
        confirmLabel: 'Clear all',
        pendingLabel: 'Cleaning...',
        onConfirm: async () => {
          clearWorkspaceArtifactsBtn.disabled = true;
          try {
            const res = await fetch('/api/workspace/cleanup', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ snapshots: true, worktrees: true })
            });
            if (!res.ok) {
              return `Failed to clean workspace (${res.status})`;
            }
            const data = await res.json();
            if (workspaceCleanupStatus) {
              workspaceCleanupStatus.textContent = `Cleaned ${data.removedSnapshots ?? 0} snapshot(s), ${data.removedWorktrees ?? 0} worktree(s), and ${data.prunedBranches ?? 0} orphaned branch(es).`;
            }
            await loadWorkspaceArtifacts();
          } finally {
            clearWorkspaceArtifactsBtn.disabled = false;
          }
        }
      });
    });
  }

  return {
    appendActivityLogEntry,
    loadActivityHistory,
    loadWorkspaceArtifacts
  };
}
