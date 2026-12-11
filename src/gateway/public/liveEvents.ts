import { escapeHtml } from './utils.js';

export interface LiveEventsDeps {
  getGatewayToken: () => string;
  getActiveTab: () => string;
  applyStatusToUI: (data: any) => void;
  loadSkills: () => void;
  loadModels: () => void;
  appendActivityLogEntry: (entry: any) => void;
  scheduleLiveRoutingRefresh: () => void;
  scheduleDiffBadgeRefresh: (delayMs: number) => void;
  handleAgentUpdate: (payload: any) => void;
  handleDaemonUpdate: (payload: any) => void;
  syncRunState: (fallbackState?: 'idle' | 'streaming' | 'awaiting_approval' | 'error' | 'rollback') => void;
}

export function initLiveEvents(deps: LiveEventsDeps): {
  connectLiveEvents: () => void;
  showApprovalPrompt: (reqData: any) => void;
} {
  function showApprovalPrompt(reqData: any) {
    let container = document.getElementById('omApprovalContainer');
    if (!container) {
      container = document.createElement('div');
      container.id = 'omApprovalContainer';
      container.className = 'om-hitl-slot om-hitl-slot-floating';
      document.body.appendChild(container);
    }
    const card = document.createElement('section');
    card.id = `approval-${reqData.id}`;
    card.className = 'om-hitl-card';
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-label', `Approval required for ${String(reqData.tool || 'tool')}`);
    const detail = reqData.command ? reqData.command : JSON.stringify(reqData.args || {}, null, 2);
    const suggestedPrefix = reqData.tool === 'exec_command' && reqData.suggestedPrefix ? String(reqData.suggestedPrefix) : '';
    const alwaysLabel = suggestedPrefix ? `Always Allow "${suggestedPrefix}"` : 'Always Allow';
    const alwaysTitle = suggestedPrefix
      ? `Grant permanent permission for commands starting with "${suggestedPrefix}"`
      : 'Grant permanent permission for this tool';
    const undoNotice = reqData.tool === 'exec_command'
      ? '<span class="om-hitl-note">Shell changes are not covered by <code>/undo</code></span>'
      : '';
    card.innerHTML = `
      <div class="om-hitl-head">
        <div class="om-hitl-title-row">
          <span class="om-hitl-badge">APPROVAL REQUIRED</span>
          <code class="om-hitl-tool">${escapeHtml(reqData.tool)}</code>
        </div>
        ${undoNotice}
      </div>
      <pre class="om-hitl-code">${escapeHtml(detail)}</pre>
      <div class="om-hitl-actions">
        <button type="button" class="om-hitl-btn om-hitl-btn-deny" data-act="deny">Deny <kbd>Esc</kbd></button>
        <button type="button" class="om-hitl-btn om-hitl-btn-always" data-act="approve-always" title="${escapeHtml(alwaysTitle)}">${escapeHtml(alwaysLabel)}</button>
        <button type="button" class="om-hitl-btn om-hitl-btn-approve" data-act="approve-once">Allow Once <kbd>⌘↵</kbd></button>
      </div>
    `;
    const respond = async (approved: boolean, scope: 'once' | 'always' = 'once') => {
      const bodyPayload: Record<string, any> = { approved, scope };
      if (scope === 'always' && suggestedPrefix) {
        bodyPayload.commandPrefix = suggestedPrefix;
      }
      await fetch(`/api/approvals/${encodeURIComponent(reqData.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload)
      });
      card.remove();
      deps.syncRunState();
    };
    card.querySelector('[data-act="approve-once"]')?.addEventListener('click', () => void respond(true, 'once'));
    card.querySelector('[data-act="approve-always"]')?.addEventListener('click', () => void respond(true, 'always'));
    card.querySelector('[data-act="deny"]')?.addEventListener('click', () => void respond(false, 'once'));
    container.appendChild(card);
    deps.syncRunState('awaiting_approval');
  }

  function connectLiveEvents() {
    try {
      const token = deps.getGatewayToken();
      const eventsUrl = token ? `/api/events?token=${encodeURIComponent(token)}` : '/api/events';
      const es = new EventSource(eventsUrl);
      es.addEventListener('config_updated', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          deps.applyStatusToUI(data);
          const tab = deps.getActiveTab();
          if (tab === 'skills') deps.loadSkills();
          if (tab === 'models') deps.loadModels();
        } catch (_) { }
      });
      es.addEventListener('activity', (ev) => {
        try {
          const entry = JSON.parse(ev.data);
          deps.appendActivityLogEntry(entry);
          if (
            entry?.type === 'step_start' ||
            entry?.type === 'tool_end' ||
            entry?.type === 'retry' ||
            entry?.type === 'fallback' ||
            entry?.type === 'done' ||
            entry?.type === 'error'
          ) {
            deps.scheduleLiveRoutingRefresh();
          }
          if (
            entry?.type === 'tool_end' ||
            entry?.type === 'done' ||
            entry?.type === 'subagent_tool_end' ||
            entry?.type === 'worktree_merged' ||
            entry?.type === 'rollback'
          ) {
            deps.scheduleDiffBadgeRefresh(150);
          }
        } catch (_) { }
      });
      es.addEventListener('agent_update', (ev) => {
        try {
          const payload = JSON.parse(ev.data);
          deps.handleAgentUpdate(payload);
          deps.scheduleDiffBadgeRefresh(250);
        } catch (_) { }
      });
      es.addEventListener('daemon_update', (ev) => {
        try {
          const payload = JSON.parse(ev.data);
          deps.handleDaemonUpdate(payload);
          deps.scheduleDiffBadgeRefresh(250);
        } catch (_) { }
      });
      es.addEventListener('approval_required', (ev) => {
        try {
          const reqData = JSON.parse(ev.data);
          showApprovalPrompt(reqData);
        } catch (_) { }
      });
      es.addEventListener('approval_resolved', (ev) => {
        try {
          const { id } = JSON.parse(ev.data);
          const el = document.getElementById(`approval-${id}`);
          if (el) el.remove();
          deps.syncRunState();
        } catch (_) { }
      });
    } catch (_) { }
  }

  return { connectLiveEvents, showApprovalPrompt };
}
