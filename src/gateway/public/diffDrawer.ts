import { escapeHtml } from './utils.js';

export interface DiffDrawerDeps {
  diffReviewDrawer: HTMLElement | null;
  diffFilesCountBadge: HTMLElement | null;
  diffDrawerFilesList: HTMLElement | null;
  diffDrawerCodeView: HTMLElement | null;
  openDiffDrawerBtn: HTMLElement | null;
  closeDiffDrawerBtn: HTMLElement | null;
  refreshDiffDrawerBtn: HTMLElement | null;
  syncRunState: (fallbackState?: 'idle' | 'streaming' | 'awaiting_approval' | 'error' | 'rollback') => void;
}

export interface DiffDrawerHandle {
  refreshDiffDrawer: () => Promise<void>;
  refreshSnapshotsList: () => Promise<void>;
  scheduleDiffBadgeRefresh: (delayMs?: number) => void;
}

export function initDiffDrawer(deps: DiffDrawerDeps): DiffDrawerHandle {
  const {
    diffReviewDrawer,
    diffFilesCountBadge,
    diffDrawerFilesList,
    diffDrawerCodeView,
    openDiffDrawerBtn,
    closeDiffDrawerBtn,
    refreshDiffDrawerBtn,
    syncRunState
  } = deps;

  let diffBadgeRefreshTimer: number | null = null;

  function scheduleDiffBadgeRefresh(delayMs = 150) {
    if (diffBadgeRefreshTimer !== null) return;
    diffBadgeRefreshTimer = window.setTimeout(() => {
      diffBadgeRefreshTimer = null;
      void refreshDiffDrawer();
    }, delayMs);
  }

  async function refreshSnapshotsList() {
    const listEl = document.getElementById('diffDrawerSnapshotsList');
    if (!listEl || diffReviewDrawer?.classList.contains('hidden')) return;
    try {
      const sRes = await fetch('/api/snapshots');
      if (!sRes.ok) return;
      const sData = await sRes.json();
      const runs = Array.isArray(sData?.snapshots) ? sData.snapshots.slice(0, 10) : [];
      if (runs.length === 0) {
        listEl.innerHTML = '<div class="activity-empty">No rollback snapshots recorded yet.</div>';
        return;
      }
      listEl.innerHTML = '';
      for (const snap of runs) {
        const runId = String(snap.runId || snap.id || '');
        const fileCount = Number(snap.fileCount ?? snap.files?.length ?? 0);
        const item = document.createElement('div');
        item.className = 'om-snapshot-item';
        item.innerHTML = `
          <div class="om-snapshot-meta">
            <code class="om-snapshot-id" title="${escapeHtml(runId)}">${escapeHtml(runId)}</code>
            <span class="om-telemetry">${fileCount} file${fileCount === 1 ? '' : 's'}</span>
          </div>
          <button type="button" class="btn-xs ghost-xs" data-rollback-run="${escapeHtml(runId)}">Rollback</button>
        `;
        item.querySelector('[data-rollback-run]')?.addEventListener('click', async (ev) => {
          const btn = ev.currentTarget as HTMLButtonElement;
          btn.disabled = true;
          btn.textContent = 'Rolling back…';
          try {
            const rbRes = await fetch(`/api/snapshots/${encodeURIComponent(runId)}/rollback`, { method: 'POST' });
            const rbData = await rbRes.json().catch(() => ({}));
            if (rbRes.ok && rbData.success) {
              syncRunState('rollback');
              btn.textContent = 'Restored';
              scheduleDiffBadgeRefresh(150);
            } else {
              btn.textContent = 'Failed';
            }
          } catch {
            btn.textContent = 'Error';
          }
        });
        listEl.appendChild(item);
      }
    } catch {
      // ignore if offline
    }
  }

  async function refreshDiffDrawer() {
    if (!diffFilesCountBadge && (!diffDrawerFilesList || !diffDrawerCodeView)) return;
    try {
      const res = await fetch('/api/git/status');
      const data = await res.json();
      const files: Array<{ path: string; status: string }> = Array.isArray(data?.files)
        ? data.files.map((f: unknown) =>
            typeof f === 'string'
              ? { path: f, status: 'M' }
              : {
                  path: String((f as Record<string, unknown>).path || (f as Record<string, unknown>).file || f),
                  status: String((f as Record<string, unknown>).status || 'M')
                }
          )
        : [
            ...(Array.isArray(data?.modified) ? data.modified.map((p: string) => ({ path: p, status: 'M' })) : []),
            ...(Array.isArray(data?.untracked) ? data.untracked.map((p: string) => ({ path: p, status: '?' })) : []),
            ...(Array.isArray(data?.staged) ? data.staged.map((p: string) => ({ path: p, status: 'A' })) : [])
          ];

      if (diffFilesCountBadge) {
        if (files.length > 0) {
          diffFilesCountBadge.textContent = String(files.length);
          diffFilesCountBadge.hidden = false;
        } else {
          diffFilesCountBadge.hidden = true;
        }
      }

      if (!diffDrawerFilesList || !diffDrawerCodeView) return;
      if (diffReviewDrawer?.classList.contains('hidden')) return;
      void refreshSnapshotsList();

      if (!data?.isGitRepo) {
        diffDrawerFilesList.innerHTML = `<div class="activity-empty">Workspace is not a Git repository.</div>`;
        diffDrawerCodeView.textContent = '';
        return;
      }
      if (files.length === 0) {
        diffDrawerFilesList.innerHTML = `<div class="activity-empty">Working tree clean — no pending diffs.</div>`;
        diffDrawerCodeView.textContent = '';
        return;
      }

      diffDrawerFilesList.innerHTML = '';
      for (const item of files) {
        const row = document.createElement('div');
        row.className = 'diff-file-item';
        row.innerHTML = `
          <button type="button" class="diff-file-select" title="${escapeHtml(item.path)}">
            <span class="diff-file-status">${escapeHtml(item.status)}</span>
            <span class="diff-file-path">${escapeHtml(item.path)}</span>
          </button>
          <button type="button" class="btn-xs danger-xs" data-revert-file="${escapeHtml(item.path)}">Revert</button>
        `;
        row.querySelector('.diff-file-select')?.addEventListener('click', async () => {
          diffDrawerCodeView.textContent = 'Loading diff...';
          try {
            const dRes = await fetch(`/api/git/diff?file=${encodeURIComponent(item.path)}`);
            const dData = await dRes.json();
            const rawDiff = dData?.diff || '(No unstaged diff — file may be untracked or staged)';
            diffDrawerCodeView.innerHTML = rawDiff
              .split('\n')
              .map((line: string) => {
                const esc = escapeHtml(line);
                if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-line-add">${esc}</span>`;
                if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-line-del">${esc}</span>`;
                return esc;
              })
              .join('\n');
          } catch (err) {
            diffDrawerCodeView.textContent = `Error loading diff: ${err instanceof Error ? err.message : String(err)}`;
          }
        });
        row.querySelector('[data-revert-file]')?.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          await fetch('/api/git/revert-file', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ file: item.path })
          });
          await refreshDiffDrawer();
        });
        diffDrawerFilesList.appendChild(row);
      }
    } catch {
      // ignore if offline
    }
  }

  openDiffDrawerBtn?.addEventListener('click', () => {
    if (!diffReviewDrawer) return;
    const willOpen = diffReviewDrawer.classList.contains('hidden');
    diffReviewDrawer.classList.toggle('hidden', !willOpen);
    if (willOpen) void refreshDiffDrawer();
  });
  closeDiffDrawerBtn?.addEventListener('click', () => diffReviewDrawer?.classList.add('hidden'));
  refreshDiffDrawerBtn?.addEventListener('click', () => void refreshDiffDrawer());

  void refreshDiffDrawer();
  window.addEventListener('focus', () => scheduleDiffBadgeRefresh(100));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleDiffBadgeRefresh(100);
  });
  window.setInterval(() => {
    if (document.visibilityState === 'visible') void refreshDiffDrawer();
  }, 4000);

  return { refreshDiffDrawer, refreshSnapshotsList, scheduleDiffBadgeRefresh };
}
