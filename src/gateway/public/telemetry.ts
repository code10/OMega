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
    const type = entry.type || 'info';
    let badgeClass = 'act-badge-info';
    let summary = '';

    if (type === 'start') {
      summary = `Task started: "${String(entry.prompt || '').slice(0, 80)}"`;
    } else if (type === 'step_start') {
      const stepsLabel = entry.maxSteps && Number(entry.maxSteps) > 0 ? String(entry.maxSteps) : 'Unlimited';
      summary = `Step ${entry.step}/${stepsLabel} [${entry.provider || ''}:${entry.model || ''}]`;
    } else if (type === 'tool_start') {
      badgeClass = 'act-badge-tool';
      summary = `Calling tool: ${entry.name}`;
    } else if (type === 'tool_end') {
      badgeClass = entry.success === false ? 'act-badge-error' : 'act-badge-success';
      summary = `Tool ${entry.name} ${entry.success === false ? 'failed' : 'completed'} (${entry.durationMs || 0}ms)`;
    } else if (type === 'fallback') {
      badgeClass = 'act-badge-warn';
      summary = `Failover: ${entry.fromProvider}/${entry.fromModel} → ${entry.toProvider}/${entry.toModel} (${entry.reasonType || 'error'})`;
    } else if (type === 'retry') {
      badgeClass = 'act-badge-warn';
      summary = `Retrying ${entry.provider}/${entry.model} (${entry.attempt}/${entry.maxRetries})`;
    } else if (type === 'done') {
      badgeClass = 'act-badge-success';
      summary = `Completed in ${entry.steps || 1} step(s)`;
    } else if (type === 'error') {
      badgeClass = 'act-badge-error';
      summary = `Error: ${String(entry.error || 'Unknown error').slice(0, 100)}`;
    } else if (type === 'aborted') {
      badgeClass = 'act-badge-warn';
      summary = `Aborted: ${entry.reason || 'Stopped by user'}`;
    } else {
      summary = JSON.stringify(entry).slice(0, 100);
    }

    return { time, type, badgeClass, summary };
  }

  function appendActivityLogEntry(entry: any) {
    if (!entry || !paramActivityFeed) return;
    const { time, type, badgeClass, summary } = formatActivityEntry(entry);
    const empty = paramActivityFeed.querySelector('.activity-empty');
    if (empty) empty.remove();
    const row = document.createElement('div');
    row.className = 'activity-entry';
    row.innerHTML = `
      <div class="activity-entry-head">
        <span class="activity-badge ${badgeClass}">${escapeHtml(type.toUpperCase())}</span>
        <span class="activity-time">${escapeHtml(time)}</span>
      </div>
      <div class="activity-entry-body">${escapeHtml(summary)}</div>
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
