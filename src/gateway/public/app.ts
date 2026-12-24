// OM Gateway — LM Studio Style Dashboard Client
import {
  byId,
  formatBytes,
  isLocalProviderName
} from './utils.js';
import { closeConfirmModal, initBugReportModal, initModals, initRoutingModal } from './modals.js';
import { initTelemetry } from './telemetry.js';
import { initParametersPanel } from './parameters.js';
import { initModels } from './models.js';
import { initSessions } from './sessions.js';
import { initTraceRenderer } from './traceRenderer.js';
import { initDeviceSpecs } from './device.js';
import { initPlugins } from './plugins.js';
import { initSkillsCatalog } from './skillsCatalog.js';
import { initUXShortcuts } from './keyboardShortcuts.js';
import { installGatewayFetchInterceptor } from './gatewayFetch.js';
import { initLiveEvents } from './liveEvents.js';
import { ACTION_ITEMS, MENTION_ITEMS, initInlineSuggestions } from './inlineSuggestions.js';
import { initVoiceInput } from './voiceInput.js';
import { initAttachmentMenus } from './attachments.js';
import { initChatSender, type ActiveSessionStream } from './chatSender.js';

const { getToken: getGatewayToken } = installGatewayFetchInterceptor();

document.addEventListener('DOMContentLoaded', () => {
  const { appendActivityLogEntry, loadActivityHistory, loadWorkspaceArtifacts } = initTelemetry();
  const { openRefViewer, closeRefViewer, closeSkillCreator } = initModals({ loadSkills: () => loadSkills() });
  const { closeBugReportModal } = initBugReportModal();
  const { refreshRouting, closeRoutingModal } = initRoutingModal();
  const { loadDeviceSpecs } = initDeviceSpecs();

  let liveRoutingRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleLiveRoutingRefresh() {
    if (liveRoutingRefreshTimer) return;
    liveRoutingRefreshTimer = setTimeout(() => {
      liveRoutingRefreshTimer = null;
      void refreshRouting();
    }, 200);
  }

  function autoResizePromptInput() {
    promptInput.style.height = 'auto';
    promptInput.style.height = `${Math.min(promptInput.scrollHeight, 180)}px`;
    updateSendBtnState();
    updateModelUsageBar();
  }

  // Navigation elements
  const railItems = document.querySelectorAll<HTMLElement>('.rail-item[data-tab]');
  const tabPanes = document.querySelectorAll<HTMLElement>('.tab-pane');
  const viewTitle = byId('viewTitle');
  const topbarSessionTag = byId('topbarSessionTag');

  // Top Bar elements
  const modelDropdownMenu = byId('modelDropdownMenu');
  const dropdownCloseBtn = byId<HTMLButtonElement>('dropdownCloseBtn');
  const topLoadedModel = byId('topLoadedModel');
  const topLoadedProvider = byId('topLoadedProvider');
  const modelQuickSearchInput = byId<HTMLInputElement>('modelQuickSearchInput');
  const modelQuickList = byId('modelQuickList');
  const gotoModelsTabBtn = byId<HTMLButtonElement>('gotoModelsTabBtn');
  const toggleParamsBtn = byId<HTMLButtonElement>('toggleParamsBtn');
  const skillsCountBadge = byId('skillsCountBadge');

  // Chat layout elements
  const sessionsSidebar = byId('sessionsSidebar');
  const toggleSessionsBtn = byId<HTMLButtonElement>('toggleSessionsBtn');
  const resetSessionsCounterBtn = byId<HTMLButtonElement>('resetSessionsCounterBtn');
  const sessionsListContainer = byId('sessionsListContainer');
  const sessionSearchInput = byId<HTMLInputElement>('sessionSearchInput');
  const createChatBtn = byId<HTMLButtonElement>('createChatBtn');
  const messagesContainer = byId('messagesContainer');
  const promptInput = byId<HTMLTextAreaElement>('promptInput');
  const voiceBtn = byId<HTMLButtonElement>('voiceBtn');
  const sendBtn = byId<HTMLButtonElement>('sendBtn');
  const inputModelTag = byId('inputModelTag');
  const inputModelSelectorBtn = byId<HTMLButtonElement>('inputModelSelectorBtn');

  const inputModelTargetPill = byId('inputModelTargetPill');
  const dropdownScopeTabs = byId('dropdownScopeTabs');

  // Reasoning Effort Toggle in input bar
  const chatEffortToggle = byId('chatEffortToggle');
  const effortTriggerBtn = byId<HTMLButtonElement>('effortTriggerBtn');
  const chatEffortOptions = byId('chatEffortOptions');
  const effortButtons = chatEffortToggle
    ? Array.from(chatEffortToggle.querySelectorAll<HTMLButtonElement>('.chat-effort-btn'))
    : [];
  const worktreeToggleBtn = byId<HTMLButtonElement>('worktreeToggleBtn');

  // Model Usage Bar elements
  const modelUsageBar = byId('modelUsageBar');
  const usageModelLabel = byId('usageModelLabel');
  const usageModeTag = byId('usageModeTag');
  const usageTokensCounter = byId('usageTokensCounter');
  const usagePctBadge = byId('usagePctBadge');
  const usageLimitLabel = byId('usageLimitLabel');
  const usageProgressFill = byId('usageProgressFill');

  // Input bar plus menu & attachments elements
  const inputPlusBtn = byId<HTMLButtonElement>('inputPlusBtn');
  const plusMenuWrap = byId('plusMenuWrap');
  const plusPopoverMenu = byId('plusPopoverMenu');
  const menuAddFile = byId('menuAddFile');
  const menuAddFolder = byId('menuAddFolder');
  const menuMentions = byId('menuMentions');
  const menuActions = byId('menuActions');
  const menuBrowser = byId('menuBrowser');
  const attachFileInput = byId<HTMLInputElement>('attachFileInput');
  const attachFolderInput = byId<HTMLInputElement>('attachFolderInput');
  const attachedChipsRow = byId('attachedChipsRow');
  const inlineSuggestionsPopover = byId('inlineSuggestionsPopover');
  const suggestionsList = byId('suggestionsList');
  const suggestionsHeader = byId('suggestionsHeader');
  const closeSuggestionsBtn = byId<HTMLButtonElement>('closeSuggestionsBtn');

  // Parameters sidebar elements
  const paramsSidebar = byId('paramsSidebar');
  const closeParamsBtn = byId<HTMLButtonElement>('closeParamsBtn');
  const systemPromptInput = byId<HTMLTextAreaElement>('systemPromptInput');
  const saveSystemPromptBtn = byId<HTMLButtonElement>('saveSystemPromptBtn');
  const tempSlider = byId<HTMLInputElement>('tempSlider');
  const tempValBadge = byId('tempValBadge');
  const metaProvider = byId('metaProvider');
  const metaModel = byId('metaModel');
  const specMemoryDir = byId('specMemoryDir');
  const specWorkspaceDir = byId('specWorkspaceDir');

  function setSpecDirValue(el: HTMLElement | null, dirPath: string) {
    if (!el) return;
    el.dataset.copyPath = dirPath;
    el.title = `Click to copy: ${dirPath}`;
    const labelEl = el.querySelector<HTMLElement>('.spec-ellipsis');
    if (labelEl) {
      labelEl.textContent = dirPath;
    } else {
      el.textContent = dirPath;
    }
  }

  function wireSpecDirCopy(el: HTMLElement | null) {
    if (!el) return;
    let resetTimer: number | undefined;
    el.addEventListener('click', async () => {
      const labelEl = el.querySelector<HTMLElement>('.spec-ellipsis');
      const rawPath = el.dataset.copyPath || labelEl?.textContent || '';
      if (!rawPath) return;
      let copied = false;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(rawPath);
          copied = true;
        }
      } catch (_) { }
      if (!copied) {
        const ta = document.createElement('textarea');
        ta.value = rawPath;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try {
          copied = document.execCommand('copy');
        } catch (_) { }
        document.body.removeChild(ta);
      }
      if (!copied) return;
      if (resetTimer) window.clearTimeout(resetTimer);
      el.classList.add('copied');
      if (labelEl) labelEl.textContent = 'Copied!';
      resetTimer = window.setTimeout(() => {
        el.classList.remove('copied');
        if (labelEl) labelEl.textContent = el.dataset.copyPath || rawPath;
      }, 1400);
    });
  }

  wireSpecDirCopy(specMemoryDir);
  wireSpecDirCopy(specWorkspaceDir);

  // Models tab elements
  const modelsFilterInput = byId<HTMLInputElement>('modelsFilterInput');
  const fullModelsGrid = byId('fullModelsGrid');
  const providerFilterPills = document.querySelectorAll<HTMLElement>('.filter-pill');

  // Skills & Telemetry elements
  const skillsList = byId('skillsList');

  const activeStreams = new Map<string, ActiveSessionStream>();
  const SEND_BTN_ICON = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"></line><polyline points="12 5 19 12 12 19"></polyline></svg>`;
  const STOP_BTN_ICON = `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" stroke="none"><rect x="5" y="5" width="14" height="14" rx="2"></rect></svg>`;

  function getCurrentSessionId(): string {
    return (topbarSessionTag?.textContent || '').trim() || 'session_1';
  }

  function isCurrentSessionStreaming(): boolean {
    return activeStreams.has(getCurrentSessionId());
  }

  function syncCurrentSessionRunUI() {
    const running = isCurrentSessionStreaming();
    setSendBtnStopMode(running);
    setRunControlsLocked(running);
    if (!running) {
      if (sendBtn) sendBtn.disabled = false;
      updateSendBtnState();
    }
  }

  function syncRunState(fallbackState?: 'idle' | 'streaming' | 'awaiting_approval' | 'error' | 'rollback') {
    const container = document.getElementById('omApprovalContainer');
    if (container && container.children.length > 0) {
      document.body.dataset.runState = 'awaiting_approval';
      return;
    }
    if (fallbackState) {
      document.body.dataset.runState = fallbackState;
      return;
    }
    document.body.dataset.runState = activeStreams.has(getCurrentSessionId()) ? 'streaming' : 'idle';
  }
  syncRunState('idle');

  function setSendBtnStopMode(stopping: boolean) {
    if (!sendBtn) return;
    sendBtn.classList.toggle('is-stopping', stopping);
    syncRunState(stopping ? 'streaming' : 'idle');
    if (stopping) {
      sendBtn.disabled = false;
      sendBtn.classList.add('active');
      sendBtn.title = 'Stop generation';
      sendBtn.setAttribute('aria-label', 'Stop generation');
      sendBtn.innerHTML = STOP_BTN_ICON;
    } else {
      sendBtn.title = 'Send Task';
      sendBtn.setAttribute('aria-label', 'Send message');
      sendBtn.innerHTML = SEND_BTN_ICON;
    }
  }

  async function stopActiveGeneration() {
    const sid = getCurrentSessionId();
    const stream = activeStreams.get(sid);
    if (stream) {
      try { stream.abortController.abort(); } catch (_) { }
    }
    try {
      await fetch('/api/chat/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid })
      });
    } catch (_) {
      // ignore network error during stop
    }
  }
  let activeTab = 'chat';
  let attachedFiles: any[] = [];

  const TAB_NAMES: Record<string, string> = {
    chat: 'Chat',
    models: 'Models',
    skills: 'Skills',
    device: 'Device'
  };

  // --------------------------------------------------------------------------
  // 1. TAB NAVIGATION
  // --------------------------------------------------------------------------
  const TAB_PANE_IDS: Record<string, string> = {
    chat: 'paneChat',
    models: 'paneModels',
    skills: 'paneSkills',
    device: 'paneDevice'
  };

  function switchTab(tab: string) {
    activeTab = tab;
    railItems.forEach((btn) => {
      const isCurrent = btn.dataset.tab === tab;
      btn.classList.toggle('active', isCurrent);
      if (isCurrent) {
        btn.setAttribute('aria-current', 'page');
      } else {
        btn.removeAttribute('aria-current');
      }
    });

    tabPanes.forEach((p) => p.classList.remove('active'));

    const paneId = TAB_PANE_IDS[tab];
    const targetPane = paneId ? document.getElementById(paneId) : null;

    if (targetPane) targetPane.classList.add('active');
    if (viewTitle) viewTitle.textContent = TAB_NAMES[tab] || 'OMega';

    const tabLoaders: Record<string, () => void> = {
      chat: () => {
        void loadSessions();
        requestAnimationFrame(() => scrollToBottom());
      },
      models: loadModels,
      skills: loadSkills,
      device: () => {
        void loadDeviceSpecs();
        void loadWorkspaceArtifacts();
      }
    };
    tabLoaders[tab]?.();
    syncLeftSidebarToggle();
  }

  function syncLeftSidebarToggle() {
    if (!toggleSessionsBtn || !sessionsSidebar) return;
    toggleSessionsBtn.classList.toggle('active', !sessionsSidebar.classList.contains('hidden'));
    toggleSessionsBtn.title = 'Toggle Sessions Sidebar';
  }

  railItems.forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab || 'chat'));
  });

  if (gotoModelsTabBtn) {
    gotoModelsTabBtn.addEventListener('click', () => {
      closeModelDropdown();
      switchTab('models');
    });
  }

  // --------------------------------------------------------------------------
  // 2. MODEL SELECTOR DROPDOWN & TOPBAR
  // --------------------------------------------------------------------------
  const {
    closeModelDropdown,
    loadModels,
    updateModelUsageBar,
    setServerContextUsage
  } = initModels({
    modelDropdownMenu,
    dropdownCloseBtn,
    topLoadedModel,
    modelQuickSearchInput,
    modelQuickList,
    inputModelTag,
    inputModelSelectorBtn,
    dropdownScopeTabs,
    modelUsageBar,
    usageModelLabel,
    usageTokensCounter,
    usagePctBadge,
    usageLimitLabel,
    usageProgressFill,
    messagesContainer,
    promptInput,
    fullModelsGrid,
    modelsTable: null,
    modelsFilterInput,
    providerFilterPills,
    getActiveTab: () => activeTab,
    getAttachedFiles: () => attachedFiles,
    applyStatusToUI,
    closePlusMenu: () => { if (typeof closePlusMenu === 'function') closePlusMenu(); },
    closeInlineSuggestions: () => { if (typeof closeInlineSuggestions === 'function') closeInlineSuggestions(); }
  });

  const {
    loadPlugins,
    closePluginsMenu,
    closePluginConnectModal,
    openPluginConnectModal,
    togglePlugin,
    disconnectPlugin,
    quickConnectBuiltin,
    getPluginsState
  } = initPlugins({
    skillsCountBadge,
    setServerContextUsage,
    closeOtherPopovers: () => {
      closeModelDropdown();
      if (typeof closePlusMenu === 'function') closePlusMenu();
      if (typeof closeInlineSuggestions === 'function') closeInlineSuggestions();
    },
    onPluginsUpdated: (_state, fromMutation) => {
      if (fromMutation) {
        void fetchSkillsOnly();
      } else {
        renderSkillsView();
      }
    }
  });

  createChatBtn.addEventListener('click', async () => {
    await resetSession();
  });

  // Toggle Left Sidebar (Sessions in Chat, Runtime in Agents)
  if (toggleSessionsBtn && sessionsSidebar) {
    toggleSessionsBtn.addEventListener('click', () => {
      sessionsSidebar.classList.toggle('hidden');
      syncLeftSidebarToggle();
    });
  }

  // Toggle Parameters Panel from Topbar
  if (toggleParamsBtn && paramsSidebar) {
    toggleParamsBtn.classList.toggle('active', !paramsSidebar.classList.contains('hidden'));
    toggleParamsBtn.addEventListener('click', () => {
      paramsSidebar.classList.toggle('hidden');
      toggleParamsBtn.classList.toggle('active', !paramsSidebar.classList.contains('hidden'));
    });
  }

  if (closeParamsBtn && paramsSidebar) {
    closeParamsBtn.addEventListener('click', () => {
      paramsSidebar.classList.add('hidden');
      if (toggleParamsBtn) toggleParamsBtn.classList.remove('active');
    });
  }

  // --------------------------------------------------------------------------
  // 3. STATUS & LIVE SSE SYNCHRONIZATION
  // --------------------------------------------------------------------------
  function applyStatusToUI(data: any) {
    const rawProv = (data.provider || 'gemini').toLowerCase();
    let prov = 'GEMINI';
    if (rawProv === 'gemini' || rawProv === 'google') prov = 'GEMINI';
    else if (rawProv === 'mock') prov = 'MOCK';
    else prov = rawProv.toUpperCase();

    const mod = data.model || 'local';
    const target = data.target || (isLocalProviderName(rawProv) ? 'local' : 'cloud');

    topLoadedModel.textContent = mod;
    topLoadedProvider.textContent = prov;
    inputModelTag.textContent = mod;

    if (inputModelTargetPill) {
      inputModelTargetPill.textContent = target.toUpperCase();
      inputModelTargetPill.className = `input-model-target-pill ${target}`;
      inputModelTargetPill.dataset.target = target;
    }
    if (usageModeTag) {
      usageModeTag.textContent = target.toUpperCase();
      usageModeTag.className = `usage-mode-tag ${target}`;
    }

    if (topbarSessionTag && data.sessionId !== undefined) topbarSessionTag.textContent = data.sessionId;
    if (skillsCountBadge && data.skillsCount !== undefined) skillsCountBadge.textContent = String(data.skillsCount);
    void refreshRouting();

    let displayProvName = rawProv;
    if (rawProv === 'gemini' || rawProv === 'google') displayProvName = 'gemini';
    else if (rawProv === 'mock') displayProvName = 'mock';

    if (metaProvider) metaProvider.textContent = displayProvName;
    if (metaModel) metaModel.textContent = mod;

    if (data.memoryDir !== undefined) setSpecDirValue(specMemoryDir, data.memoryDir);
    if (data.workspaceDir !== undefined) setSpecDirValue(specWorkspaceDir, data.workspaceDir);

    if (data.contextUsage !== undefined) {
      setServerContextUsage(data.contextUsage);
    } else {
      updateModelUsageBar();
    }
  }

  async function loadStatus() {
    try {
      const res = await fetch('/api/status');
      if (!res.ok) return;
      const data = await res.json();
      applyStatusToUI(data);
    } catch (e) {
      console.warn('Failed to load status', e);
    }
  }

  const { connectLiveEvents, showApprovalPrompt, dismissApprovalPrompt } = initLiveEvents({
    getGatewayToken,
    getActiveTab: () => activeTab,
    applyStatusToUI,
    loadSkills: () => loadSkills(),
    loadModels: () => loadModels(),
    appendActivityLogEntry,
    scheduleLiveRoutingRefresh,
    syncRunState
  });

  // Unified global keyboard workflow (modals -> drawer -> popovers -> HITL -> stream abort -> rails)
  document.addEventListener('keydown', (e: KeyboardEvent) => {
    const approvalSlot = document.getElementById('omApprovalContainer');
    const pendingCard = approvalSlot?.querySelector('.om-hitl-card') as HTMLElement | null;

    if (pendingCard && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      (pendingCard.querySelector('[data-act="approve-once"]') as HTMLButtonElement | null)?.click();
      return;
    }

    if (e.key === 'Escape') {
      const hasOpenModal = Array.from(document.querySelectorAll<HTMLElement>('.modal-backdrop')).some(
        (el) => window.getComputedStyle(el).display !== 'none'
      );
      if (hasOpenModal) {
        e.preventDefault();
        closeRefViewer();
        closeSkillCreator();
        closePluginConnectModal();
        closeRoutingModal();
        closeBugReportModal();
        closeConfirmModal();
        return;
      }

      const openPopover = document.querySelector<HTMLElement>(
        '.plugins-popover.show, .model-dropdown-menu.show, .plus-popover-menu.show'
      );
      if (openPopover) {
        e.preventDefault();
        closePluginsMenu();
        modelDropdownMenu?.classList.remove('show');
        plusPopoverMenu?.classList.remove('show');
        inlineSuggestionsPopover?.classList.remove('show');
        return;
      }

      if (pendingCard) {
        e.preventDefault();
        (pendingCard.querySelector('[data-act="deny"]') as HTMLButtonElement | null)?.click();
        return;
      }

      if (activeStreams.has(getCurrentSessionId())) {
        e.preventDefault();
        void stopActiveGeneration();
        return;
      }
      return;
    }

    if (!e.metaKey && !e.ctrlKey && !e.altKey && activeTab === 'chat') {
      const tag = (e.target as HTMLElement | null)?.tagName || '';
      const isEditable =
        tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean((e.target as HTMLElement | null)?.isContentEditable);
      if (!isEditable && e.key === '[') {
        e.preventDefault();
        sessionsSidebar?.classList.toggle('collapsed');
      }
    }
  });

  // --------------------------------------------------------------------------
  // 4. TRACE RENDERER & CHAT SESSIONS MANAGEMENT
  // --------------------------------------------------------------------------
  const {
    scrollToBottom,
    appendCopyAction,
    appendUserMessage,
    createAgentMessageContainer,
    handleAgentEvent
  } = initTraceRenderer({
    messagesContainer,
    topLoadedModel,
    inputModelTag,
    updateModelUsageBar
  });

  const {
    loadSessions,
    clearChatPage,
    resetSession
  } = initSessions({
    sessionsListContainer,
    sessionSearchInput,
    topbarSessionTag,
    messagesContainer,
    resetSessionsCounterBtn,
    appendUserMessage,
    createAgentMessageContainer,
    appendCopyAction,
    scrollToBottom,
    updateModelUsageBar,
    setServerContextUsage,
    getActiveStream: (sid?: string) => activeStreams.get(sid || getCurrentSessionId()) || null,
    isSessionRunning: (sid: string) => activeStreams.has(sid),
    onSessionChanged: (sid: string, preset?: { provider?: string; model?: string; target?: string; contextUsage?: any }) => {
      if (preset && (preset.provider || preset.model)) {
        applyStatusToUI({
          provider: preset.provider,
          model: preset.model,
          target: preset.target,
          sessionId: sid,
          contextUsage: preset.contextUsage
        });
      }
      syncCurrentSessionRunUI();
    },
    clearAttachments: () => {
      attachedFiles = [];
      renderAttachedChips();
    }
  });

  // --------------------------------------------------------------------------
  // 6. PARAMETERS SIDEBAR CONTROLS & EFFORT MEASURE
  // --------------------------------------------------------------------------
  type EffortLevel = 'low' | 'medium' | 'high';
  const storedEffort = localStorage.getItem('om_chat_effort');
  let currentEffort: EffortLevel =
    storedEffort === 'low' || storedEffort === 'medium' || storedEffort === 'high' ? storedEffort : 'medium';

  function setRunControlsLocked(locked: boolean) {
    const lockTitle = locked ? 'Locked while model is running' : '';

    // 1. Reasoning Effort
    if (chatEffortToggle) {
      chatEffortToggle.classList.toggle('is-locked', locked);
      if (locked) setEffortDrawerOpen(false);
    }
    if (effortTriggerBtn) {
      effortTriggerBtn.disabled = locked;
      effortTriggerBtn.title = locked ? lockTitle : 'Reasoning effort (click to adjust)';
    }
    effortButtons.forEach((btn) => {
      btn.disabled = locked;
    });

    // 2. Plus menu, Cloud/Local toggle, and Model Selector
    if (locked) {
      closePlusMenu();
      closeModelDropdown();
    }
    for (const [btn, defaultTitle] of [
      [inputPlusBtn, 'Attach files or folders'],
      [inputModelSelectorBtn, 'Select model']
    ] as Array<[HTMLButtonElement | null, string]>) {
      if (!btn) continue;
      btn.disabled = locked;
      btn.classList.toggle('is-locked', locked);
      btn.title = locked ? lockTitle : defaultTitle;
    }

    // 3. Temperature, Max Steps, Routing & Context, and Machine Permissions sections
    for (const sectionId of ['temperatureSection', 'maxStepsSection', 'routingControlsSection', 'machinePermissionsSection']) {
      const section = document.getElementById(sectionId);
      if (!section) continue;
      section.classList.toggle('is-locked', locked);
      section.setAttribute('aria-disabled', locked ? 'true' : 'false');
      if (locked) {
        section.setAttribute('title', lockTitle);
      } else {
        section.removeAttribute('title');
      }
      section
        .querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>('button, input, select')
        .forEach((el) => {
          el.disabled = locked;
        });
    }
  }

  function setEffortDrawerOpen(isOpen: boolean) {
    if (!chatEffortToggle) return;
    if (isOpen && isCurrentSessionStreaming()) return;
    chatEffortToggle.classList.toggle('open', isOpen);
    if (effortTriggerBtn) effortTriggerBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    if (chatEffortOptions) chatEffortOptions.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
  }

  function setActiveEffort(effort: EffortLevel, persist = false) {
    currentEffort = effort;
    localStorage.setItem('om_chat_effort', effort);
    if (effortTriggerBtn) {
      effortTriggerBtn.title = `Reasoning effort: ${effort} (click to adjust)`;
    }
    for (const btn of effortButtons) {
      const isSelected = btn.dataset.effort === effort;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
    }
    if (persist) {
      fetch('/api/system-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ effort })
      }).catch(() => { });
    }
  }

  setActiveEffort(currentEffort, false);
  if (effortTriggerBtn) {
    effortTriggerBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const nextOpen = !chatEffortToggle?.classList.contains('open');
      setEffortDrawerOpen(nextOpen);
    });
  }
  for (const btn of effortButtons) {
    btn.addEventListener('click', () => {
      const val = btn.dataset.effort;
      if (val === 'low' || val === 'medium' || val === 'high') {
        setActiveEffort(val, true);
        setEffortDrawerOpen(false);
      }
    });
  }
  document.addEventListener('click', (e) => {
    if (chatEffortToggle && !chatEffortToggle.contains(e.target as Node)) {
      setEffortDrawerOpen(false);
    }
  });

  let currentWorktree = localStorage.getItem('om_chat_worktree') === 'true';
  function setWorktreeActive(active: boolean) {
    currentWorktree = active;
    localStorage.setItem('om_chat_worktree', active ? 'true' : 'false');
    if (worktreeToggleBtn) {
      worktreeToggleBtn.classList.toggle('active', active);
      worktreeToggleBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }
  setWorktreeActive(currentWorktree);
  if (worktreeToggleBtn) {
    worktreeToggleBtn.addEventListener('click', () => {
      setWorktreeActive(!currentWorktree);
    });
  }

  const { loadParameters } = initParametersPanel({
    systemPromptInput,
    saveSystemPromptBtn,
    tempSlider,
    tempValBadge,
    onEffortLoaded: (effort) => setActiveEffort(effort, false)
  });

  // --------------------------------------------------------------------------
  // 7. ATTACHMENTS, PLUS MENU & CHAT EXECUTION
  // --------------------------------------------------------------------------

  function updateSendBtnState() {
    if (isCurrentSessionStreaming()) {
      setSendBtnStopMode(true);
      return;
    }
    const hasText = promptInput && promptInput.value.trim().length > 0;
    const hasFiles = attachedFiles.length > 0;
    if (sendBtn) {
      if (hasText || hasFiles) {
        sendBtn.classList.add('active');
      } else {
        sendBtn.classList.remove('active');
      }
    }
  }

  function renderAttachedChips() {
    if (!attachedChipsRow) return;
    if (attachedFiles.length === 0) {
      attachedChipsRow.style.display = 'none';
      attachedChipsRow.innerHTML = '';
      updateSendBtnState();
      updateModelUsageBar();
      return;
    }

    attachedChipsRow.style.display = 'flex';
    attachedChipsRow.innerHTML = '';

    attachedFiles.forEach((fileItem) => {
      const chip = document.createElement('div');
      chip.className = 'attached-chip';

      const icon = document.createElement('span');
      icon.className = 'attached-chip-icon';
      icon.innerHTML = fileItem.isFolder
        ? `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`
        : `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>`;

      const name = document.createElement('span');
      name.className = 'attached-chip-name';
      name.textContent = fileItem.name;
      name.title = fileItem.name;

      const size = document.createElement('span');
      size.className = 'attached-chip-size';
      size.textContent = fileItem.isFolder
        ? `${fileItem.filesCount || 1} file(s)`
        : formatBytes(fileItem.size);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'attached-chip-remove';
      removeBtn.innerHTML = '&times;';
      removeBtn.title = 'Remove';
      removeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        attachedFiles = attachedFiles.filter((f) => f.id !== fileItem.id);
        renderAttachedChips();
      });

      chip.appendChild(icon);
      chip.appendChild(name);
      chip.appendChild(size);
      chip.appendChild(removeBtn);
      attachedChipsRow.appendChild(chip);
    });

    updateSendBtnState();
    updateModelUsageBar();
  }

  // Toggle plus menu
  if (inputPlusBtn && plusPopoverMenu) {
    inputPlusBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = plusPopoverMenu.classList.contains('open');
      if (isOpen) {
        closePlusMenu();
      } else {
        openPlusMenu();
      }
    });
  }

  const { openPlusMenu, closePlusMenu } = initAttachmentMenus({
    plusPopoverMenu,
    inputPlusBtn,
    plusMenuWrap,
    menuAddFile,
    attachFileInput,
    menuAddFolder,
    attachFolderInput,
    menuMentions,
    menuActions,
    menuBrowser,
    promptInput,
    attachedFiles,
    renderAttachedChips,
    updateSendBtnState,
    closeModelDropdown,
    getSuggestionHandlers: () => ({ insertTextAtCursor, showSuggestions, closeInlineSuggestions })
  });

  const { insertTextAtCursor, showSuggestions, closeInlineSuggestions } = initInlineSuggestions({
    promptInput,
    inlineSuggestionsPopover,
    suggestionsList,
    suggestionsHeader,
    closeSuggestionsBtn,
    autoResizePromptInput,
    closeModelDropdown: () => { if (typeof closeModelDropdown === 'function') closeModelDropdown(); },
    closePlusMenu,
    sendMessage: () => { void sendMessage(); }
  });

  sendBtn.addEventListener('click', () => {
    if (isCurrentSessionStreaming()) {
      stopActiveGeneration();
    } else {
      sendMessage();
    }
  });

  const { stopIfRecording: stopVoiceIfRecording } = initVoiceInput({
    voiceBtn,
    promptInput,
    autoResizePromptInput,
    updateSendBtnState
  });

  document.querySelectorAll<HTMLElement>('.prompt-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      promptInput.value = chip.dataset.prompt || '';
      updateSendBtnState();
      sendMessage();
    });
  });

  const { sendMessage } = initChatSender({
    promptInput,
    messagesContainer,
    inputModelTag,
    metaProvider,
    tempSlider,
    activeStreams,
    getCurrentSessionId,
    getAttachedFiles: () => attachedFiles,
    clearAttachedFiles: () => { attachedFiles = []; },
    getCurrentEffort: () => currentEffort,
    getCurrentWorktree: () => currentWorktree,
    stopVoiceIfRecording,
    renderAttachedChips,
    updateSendBtnState,
    clearChatPage,
    resetSession,
    switchTab,
    appendUserMessage,
    createAgentMessageContainer,
    scrollToBottom,
    syncCurrentSessionRunUI,
    loadSessions,
    showApprovalPrompt,
    dismissApprovalPrompt,
    handleAgentEvent,
    setServerContextUsage
  });

  // --------------------------------------------------------------------------
  // 8. SKILLS CATALOG, MCP & PLUGINS, AND INTERACTIVE REFERENCE VIEWER
  // --------------------------------------------------------------------------
  const {
    renderSkillsView,
    fetchSkillsOnly,
    loadSkills
  } = initSkillsCatalog({
    skillsList,
    ACTION_ITEMS,
    MENTION_ITEMS,
    getPluginsState,
    openPluginConnectModal,
    togglePlugin,
    disconnectPlugin,
    quickConnectBuiltin,
    loadPlugins,
    openRefViewer
  });

  // --------------------------------------------------------------------------
  initUXShortcuts({
    promptInput,
    switchTab,
    resetSession,
    loadStatus,
    sessionsListContainer,
    sessionsSidebar,
    toggleParamsBtn,
    worktreeToggleBtn,
    getActiveTab: () => activeTab
  });

  // 10. INITIALIZATION
  // --------------------------------------------------------------------------
  loadStatus();
  void loadModels();
  void loadPlugins();
  loadParameters();
  loadSessions();
  loadActivityHistory();
  connectLiveEvents();
});
