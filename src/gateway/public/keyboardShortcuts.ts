import { initCommandPalette, type CommandPaletteDeps } from './commandPalette.js';

/**
 * Power-user keyboard shortcuts:
 * - Ctrl/Cmd+K: unified Command Palette (tabs, sessions, models, actions)
 * - /: focus message composer
 * - ?: toggle Keyboard Shortcuts cheat-sheet modal
 */

export interface UXShortcutsDeps extends Omit<CommandPaletteDeps, 'onOpenShortcuts'> {
  promptInput: HTMLTextAreaElement;
  getActiveTab: () => string;
}

const SHORTCUTS_LIST: Array<[string, string]> = [
  ['Ctrl + K', 'Open Command Palette (tabs, models, sessions, actions)'],
  ['/', 'Focus message composer'],
  ['[', 'Toggle sessions rail'],
  [']', 'Toggle diff & snapshots drawer'],
  ['Ctrl + Enter', 'Approve pending tool request'],
  ['Esc', 'Close modal / deny approval / stop stream'],
  ['?', 'Toggle this shortcuts guide']
];

export function initUXShortcuts(deps: UXShortcutsDeps): { closeShortcutsModal: () => void } {
  const { promptInput, getActiveTab } = deps;

  let overlay: HTMLDivElement | null = null;
  function ensureOverlay(): HTMLDivElement {
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.className = 'shortcuts-overlay';
    overlay.id = 'shortcutsOverlay';
    overlay.hidden = true;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', 'Keyboard shortcuts');
    overlay.innerHTML = `
      <div class="shortcuts-card">
        <div class="shortcuts-header">
          <h4>Keyboard Shortcuts</h4>
          <button type="button" class="shortcuts-close-btn" aria-label="Close shortcuts">&times;</button>
        </div>
        <div class="shortcuts-list">
          ${SHORTCUTS_LIST.map(([key, desc]) => `
            <div class="shortcuts-row">
              <span class="shortcuts-desc">${desc}</span>
              <kbd class="shortcuts-kbd">${key}</kbd>
            </div>
          `).join('')}
        </div>
      </div>
    `;
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay || (ev.target as HTMLElement).closest('.shortcuts-close-btn')) {
        closeShortcutsModal();
      }
    });
    document.body.appendChild(overlay);
    return overlay;
  }

  function closeShortcutsModal() {
    if (overlay) overlay.hidden = true;
  }

  function toggleShortcutsModal() {
    const el = ensureOverlay();
    el.hidden = !el.hidden;
  }

  const palette = initCommandPalette({
    switchTab: deps.switchTab,
    resetSession: deps.resetSession,
    loadStatus: deps.loadStatus,
    sessionsListContainer: deps.sessionsListContainer,
    sessionsSidebar: deps.sessionsSidebar,
    openDiffDrawerBtn: deps.openDiffDrawerBtn,
    toggleParamsBtn: deps.toggleParamsBtn,
    worktreeToggleBtn: deps.worktreeToggleBtn,
    planModeToggleBtn: deps.planModeToggleBtn,
    onOpenShortcuts: toggleShortcutsModal
  });

  document.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape' && palette.isOpen()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      palette.closePalette();
      return;
    }

    if (e.key === 'Escape' && overlay && !overlay.hidden) {
      e.preventDefault();
      e.stopImmediatePropagation();
      closeShortcutsModal();
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (palette.isOpen()) palette.closePalette();
      else palette.openPalette();
      return;
    }

    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = (e.target as HTMLElement | null)?.tagName || '';
    const isEditable =
      tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean((e.target as HTMLElement | null)?.isContentEditable);
    if (isEditable) return;

    if (e.key === '?') {
      e.preventDefault();
      toggleShortcutsModal();
      return;
    }

    if (e.key === '/' && getActiveTab() === 'chat') {
      e.preventDefault();
      promptInput.focus();
    }
  });

  return { closeShortcutsModal };
}
