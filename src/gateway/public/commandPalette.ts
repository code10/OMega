import { escapeHtml } from './utils.js';

export interface CommandPaletteDeps {
  switchTab: (tab: string) => void;
  resetSession: () => Promise<void>;
  loadStatus: () => Promise<void>;
  sessionsListContainer: HTMLElement | null;
  sessionsSidebar: HTMLElement | null;
  openDiffDrawerBtn: HTMLElement | null;
  toggleParamsBtn: HTMLElement | null;
  worktreeToggleBtn: HTMLElement | null;
  planModeToggleBtn: HTMLElement | null;
  onOpenShortcuts: () => void;
}

interface PaletteItem {
  id: string;
  group: 'Action' | 'Tab' | 'Session' | 'Model';
  title: string;
  subtitle?: string;
  keywords?: string;
  run: () => void | Promise<void>;
}

const TAB_ITEMS: Array<{ id: string; title: string; subtitle: string }> = [
  { id: 'chat', title: 'Chat', subtitle: 'Main agent conversation & live traces' },
  { id: 'agents', title: 'Agents & Swarms', subtitle: 'Persistent workers and detached swarms' },
  { id: 'automations', title: 'Automations', subtitle: 'Cron, file-watch, and webhook triggers' },
  { id: 'models', title: 'Models', subtitle: 'Browse cloud & local models' },
  { id: 'skills', title: 'Skills & MCP', subtitle: 'Installed tools, workflows, and plugins' },
  { id: 'memory', title: 'Memory', subtitle: 'MEMORY.md and daily activity journals' },
  { id: 'system', title: 'Developer & Telemetry', subtitle: 'Audit ledger, cost telemetry, and replay' },
  { id: 'device', title: 'Device Specs', subtitle: 'CPU, GPU, RAM, and local model advisor' }
];

export function initCommandPalette(deps: CommandPaletteDeps): {
  openPalette: () => void;
  closePalette: () => void;
  isOpen: () => boolean;
} {
  let overlay: HTMLDivElement | null = null;
  let inputEl: HTMLInputElement | null = null;
  let listEl: HTMLDivElement | null = null;

  let allItems: PaletteItem[] = [];
  let filteredItems: PaletteItem[] = [];
  let selectedIdx = 0;
  let lastFetchAt = 0;
  let cachedDynamicItems: PaletteItem[] = [];

  function buildStaticItems(): PaletteItem[] {
    const actions: PaletteItem[] = [
      {
        id: 'act:new-session',
        group: 'Action',
        title: 'New Session',
        subtitle: 'Start a fresh conversation',
        keywords: 'clear reset chat',
        run: () => {
          deps.switchTab('chat');
          return deps.resetSession();
        }
      },
      {
        id: 'act:diff-drawer',
        group: 'Action',
        title: 'Toggle Diff & Snapshots Drawer',
        subtitle: 'Inspect git changes and rollback snapshots',
        keywords: 'git diff revert rollback ]',
        run: () => {
          deps.switchTab('chat');
          deps.openDiffDrawerBtn?.click();
        }
      },
      {
        id: 'act:params-sidebar',
        group: 'Action',
        title: 'Toggle Parameters & System Panel',
        subtitle: 'Temperature, max steps, routing, permissions',
        keywords: 'settings routing strategy permissions',
        run: () => {
          deps.switchTab('chat');
          deps.toggleParamsBtn?.click();
        }
      },
      {
        id: 'act:sessions-rail',
        group: 'Action',
        title: 'Toggle Sessions Rail',
        subtitle: 'Show or hide the left sessions sidebar',
        keywords: 'sidebar history [',
        run: () => {
          deps.switchTab('chat');
          deps.sessionsSidebar?.classList.toggle('collapsed');
        }
      },
      {
        id: 'act:plan-mode',
        group: 'Action',
        title: 'Toggle Plan Mode',
        subtitle: 'Read-only planning before executing edits',
        keywords: 'plan approve',
        run: () => {
          deps.switchTab('chat');
          deps.planModeToggleBtn?.click();
        }
      },
      {
        id: 'act:worktree',
        group: 'Action',
        title: 'Toggle Git Worktree Isolation',
        subtitle: 'Isolate task edits on a temporary branch',
        keywords: 'branch isolate worktree',
        run: () => {
          deps.switchTab('chat');
          deps.worktreeToggleBtn?.click();
        }
      },
      {
        id: 'act:shortcuts',
        group: 'Action',
        title: 'Keyboard Shortcuts',
        subtitle: 'View all keyboard shortcuts (?)',
        keywords: 'help hotkeys ?',
        run: () => deps.onOpenShortcuts()
      }
    ];

    const tabs: PaletteItem[] = TAB_ITEMS.map((t) => ({
      id: `tab:${t.id}`,
      group: 'Tab',
      title: t.title,
      subtitle: t.subtitle,
      keywords: `tab view goto ${t.id}`,
      run: () => deps.switchTab(t.id)
    }));

    return [...actions, ...tabs];
  }

  async function refreshDynamicItems(): Promise<void> {
    const now = Date.now();
    if (now - lastFetchAt < 12_000 && cachedDynamicItems.length > 0) return;
    lastFetchAt = now;

    const dynamic: PaletteItem[] = [];

    // 1. Sessions from rendered DOM or API
    try {
      const sRes = await fetch('/api/sessions');
      if (sRes.ok) {
        const sData = await sRes.json();
        const sessions = Array.isArray(sData?.sessions) ? sData.sessions.slice(0, 20) : [];
        for (const s of sessions) {
          const id = String(s.id || '');
          if (!id) continue;
          const title = String(s.title || s.preview || id).trim();
          dynamic.push({
            id: `session:${id}`,
            group: 'Session',
            title: title.length > 64 ? `${title.slice(0, 64)}…` : title,
            subtitle: id,
            keywords: `chat history ${id}`,
            run: () => {
              deps.switchTab('chat');
              const row = deps.sessionsListContainer?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"], [data-session-id="${CSS.escape(id)}"]`);
              if (row) {
                row.click();
              } else {
                void fetch('/api/sessions/switch', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ sessionId: id })
                }).then(() => deps.loadStatus());
              }
            }
          });
        }
      }
    } catch {
      // ignore
    }

    // 2. Models from /api/models
    try {
      const mRes = await fetch('/api/models');
      if (mRes.ok) {
        const mData = await mRes.json();
        const models = Array.isArray(mData?.models) ? mData.models.slice(0, 40) : [];
        for (const m of models) {
          const modelId = String(m.id || '');
          const provider = String(m.provider || '');
          if (!modelId || !provider) continue;
          dynamic.push({
            id: `model:${provider}/${modelId}`,
            group: 'Model',
            title: String(m.name || modelId),
            subtitle: `${provider} · ${modelId}`,
            keywords: `switch provider model ${provider} ${modelId}`,
            run: async () => {
              await fetch('/api/provider', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ provider, model: modelId })
              });
              await deps.loadStatus();
            }
          });
        }
      }
    } catch {
      // ignore
    }

    cachedDynamicItems = dynamic;
    allItems = [...buildStaticItems(), ...cachedDynamicItems];
    if (isOpen()) {
      renderList(inputEl?.value || '');
    }
  }

  function ensureOverlay(): HTMLDivElement {
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.className = 'cmd-palette-overlay';
    overlay.id = 'commandPaletteOverlay';
    overlay.hidden = true;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', 'Command Palette');
    overlay.innerHTML = `
      <div class="cmd-palette-card">
        <div class="cmd-palette-input-wrap">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="8"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
          <input type="text" class="cmd-palette-input" id="cmdPaletteInput" placeholder="Jump to tab, session, model, or action..." autocomplete="off" />
          <kbd class="shortcuts-kbd">Esc</kbd>
        </div>
        <div class="cmd-palette-list" id="cmdPaletteList" role="listbox"></div>
        <div class="cmd-palette-footer">
          <span><kbd class="shortcuts-kbd">↑↓</kbd> navigate</span>
          <span><kbd class="shortcuts-kbd">Enter</kbd> select</span>
          <span><kbd class="shortcuts-kbd">Esc</kbd> close</span>
        </div>
      </div>
    `;
    inputEl = overlay.querySelector('#cmdPaletteInput');
    listEl = overlay.querySelector('#cmdPaletteList');

    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) closePalette();
    });

    inputEl?.addEventListener('input', () => {
      selectedIdx = 0;
      renderList(inputEl?.value || '');
    });

    inputEl?.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        if (filteredItems.length > 0) {
          selectedIdx = (selectedIdx + 1) % filteredItems.length;
          updateActiveItemDOM();
        }
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        if (filteredItems.length > 0) {
          selectedIdx = (selectedIdx - 1 + filteredItems.length) % filteredItems.length;
          updateActiveItemDOM();
        }
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        const chosen = filteredItems[selectedIdx];
        if (chosen) {
          closePalette();
          void chosen.run();
        }
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        closePalette();
      }
    });

    document.body.appendChild(overlay);
    return overlay;
  }

  function updateActiveItemDOM() {
    if (!listEl) return;
    const rows = Array.from(listEl.querySelectorAll<HTMLButtonElement>('.cmd-palette-item'));
    rows.forEach((row, idx) => {
      const active = idx === selectedIdx;
      row.classList.toggle('active', active);
      row.setAttribute('aria-selected', active ? 'true' : 'false');
      if (active) row.scrollIntoView({ block: 'nearest' });
    });
  }

  function renderList(rawQuery: string) {
    if (!listEl) return;
    const q = rawQuery.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];

    filteredItems = tokens.length === 0
      ? allItems.slice(0, 24)
      : allItems.filter((item) => {
          const hay = `${item.group} ${item.title} ${item.subtitle || ''} ${item.keywords || ''}`.toLowerCase();
          return tokens.every((tok) => hay.includes(tok));
        }).slice(0, 30);

    if (selectedIdx >= filteredItems.length) selectedIdx = 0;

    if (filteredItems.length === 0) {
      listEl.innerHTML = `<div class="cmd-palette-empty">No matching commands, tabs, sessions, or models.</div>`;
      return;
    }

    listEl.innerHTML = filteredItems
      .map(
        (item, idx) => `
        <button type="button" class="cmd-palette-item${idx === selectedIdx ? ' active' : ''}" role="option" aria-selected="${idx === selectedIdx ? 'true' : 'false'}" data-idx="${idx}">
          <div class="cmd-palette-item-main">
            <span class="cmd-palette-title">${escapeHtml(item.title)}</span>
            ${item.subtitle ? `<span class="cmd-palette-sub">${escapeHtml(item.subtitle)}</span>` : ''}
          </div>
          <span class="cmd-palette-badge cmd-badge-${item.group.toLowerCase()}">${item.group}</span>
        </button>
      `
      )
      .join('');

    listEl.querySelectorAll<HTMLButtonElement>('.cmd-palette-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.idx);
        const chosen = filteredItems[idx];
        if (chosen) {
          closePalette();
          void chosen.run();
        }
      });
      btn.addEventListener('mouseenter', () => {
        selectedIdx = Number(btn.dataset.idx);
        updateActiveItemDOM();
      });
    });
  }

  function isOpen(): boolean {
    return Boolean(overlay && !overlay.hidden);
  }

  function openPalette() {
    const el = ensureOverlay();
    allItems = [...buildStaticItems(), ...cachedDynamicItems];
    selectedIdx = 0;
    el.hidden = false;
    if (inputEl) {
      inputEl.value = '';
      inputEl.focus();
    }
    renderList('');
    void refreshDynamicItems();
  }

  function closePalette() {
    if (overlay) overlay.hidden = true;
  }

  return { openPalette, closePalette, isOpen };
}
