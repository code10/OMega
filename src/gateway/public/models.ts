import { escapeHtml, formatTokens, isLocalProviderName, MODEL_LIMITS_MAP } from './utils.js';
import { renderModelCardHtml } from './components.js';

export interface ContextUsageSnapshot {
  usedTokens: number;
  contextLimit?: number;
  historyTokens?: number;
  systemTokens?: number;
  toolsTokens?: number;
  overheadTokens?: number;
  lastPromptTokens?: number;
  lastCompletionTokens?: number;
  sessionTotalTokens?: number;
  messageCount?: number;
  source?: 'provider' | 'bpe' | 'idle';
}

export interface ModelsDeps {
  modelDropdownMenu: HTMLElement;
  dropdownCloseBtn: HTMLButtonElement;
  topLoadedModel: HTMLElement;
  modelQuickSearchInput: HTMLInputElement;
  modelQuickList: HTMLElement;
  inputModelTag: HTMLElement;
  inputModelSelectorBtn: HTMLButtonElement | null;
  dropdownScopeTabs: HTMLElement | null;
  modelUsageBar: HTMLElement | null;
  usageModelLabel: HTMLElement | null;
  usageTokensCounter: HTMLElement | null;
  usagePctBadge: HTMLElement | null;
  usageLimitLabel: HTMLElement | null;
  usageProgressFill: HTMLElement | null;
  messagesContainer: HTMLElement | null;
  promptInput: HTMLTextAreaElement | null;
  fullModelsGrid: HTMLElement | null;
  modelsTable: HTMLElement | null;
  modelsFilterInput: HTMLInputElement | null;
  providerFilterPills: NodeListOf<HTMLElement>;
  getActiveTab: () => string;
  getAttachedFiles: () => any[];
  applyStatusToUI: (data: any) => void;
  closePlusMenu: () => void;
  closeInlineSuggestions: () => void;
}

export function initModels(deps: ModelsDeps) {
  const {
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
    modelsTable,
    modelsFilterInput,
    providerFilterPills,
    getActiveTab,
    getAttachedFiles,
    applyStatusToUI,
    closePlusMenu,
    closeInlineSuggestions
  } = deps;

  let cachedModels: any[] = [];
  let cachedHardware: any = null;
  let activeModelScope = 'all';
  let currentProviderFilter = 'all';
  let serverContextUsage: ContextUsageSnapshot | null = null;

  const modelsHardwareBanner = document.getElementById('modelsHardwareBanner');
  const hfAdvisorInput = document.getElementById('hfAdvisorInput') as HTMLInputElement | null;
  const hfAdvisorBtn = document.getElementById('hfAdvisorBtn') as HTMLButtonElement | null;
  const hfAdvisorResults = document.getElementById('hfAdvisorResults');

  const usageStatusDot = document.getElementById('usageStatusDot');
  const usageDraftBadge = document.getElementById('usageDraftBadge');
  const usageSourceBadge = document.getElementById('usageSourceBadge');
  const usagePopoverRows = document.getElementById('usagePopoverRows');
  const usageRingArc = document.getElementById('usageRingArc') as SVGCircleElement | null;
  const RING_CIRCUMFERENCE = 2 * Math.PI * 7.5;

  function setServerContextUsage(usage: ContextUsageSnapshot | null | undefined) {
    if (usage && typeof usage === 'object' && typeof usage.usedTokens === 'number') {
      serverContextUsage = usage;
    } else if (usage === null) {
      serverContextUsage = null;
    }
    updateModelUsageBar();
  }

  function toggleModelDropdown() {
    const isShowing = modelDropdownMenu.classList.contains('show');
    if (isShowing) {
      closeModelDropdown();
    } else {
      closePlusMenu();
      closeInlineSuggestions();
      modelDropdownMenu.classList.add('show');
      if (inputModelSelectorBtn) inputModelSelectorBtn.classList.add('active');
      modelQuickSearchInput.focus();
      void populateQuickModelDropdown();
    }
  }

  function closeModelDropdown() {
    modelDropdownMenu.classList.remove('show');
    if (inputModelSelectorBtn) inputModelSelectorBtn.classList.remove('active');
  }

  function setDropdownScope(scope: string) {
    activeModelScope = scope;
    if (dropdownScopeTabs) {
      dropdownScopeTabs.querySelectorAll<HTMLElement>('.dropdown-scope-btn').forEach((btn) => {
        if (btn.dataset.scope === scope) {
          btn.classList.add('active');
        } else {
          btn.classList.remove('active');
        }
      });
    }
    renderQuickModelList(cachedModels);
  }

  async function populateQuickModelDropdown() {
    if (cachedModels.length === 0) {
      await fetchModels();
    }
    renderQuickModelList(cachedModels);
  }

  function renderQuickModelList(models: any[]) {
    const query = (modelQuickSearchInput.value || '').trim().toLowerCase();
    const currentModel = (topLoadedModel.textContent || '').trim().toLowerCase();

    const filtered = models.filter((m: any) => {
      if (activeModelScope !== 'all') {
        const target = m.target || (isLocalProviderName(m.provider) ? 'local' : 'cloud');
        if (target !== activeModelScope) return false;
      }
      if (!query) return true;
      return (
        m.id.toLowerCase().includes(query) ||
        (m.displayName && m.displayName.toLowerCase().includes(query)) ||
        (m.provider && m.provider.toLowerCase().includes(query)) ||
        (m.target && m.target.toLowerCase().includes(query))
      );
    });

    if (filtered.length === 0) {
      const scopeLabel = activeModelScope !== 'all' ? ` ${activeModelScope}` : '';
      modelQuickList.innerHTML = `<div class="dropdown-loading-item">No${scopeLabel} models matching query</div>`;
      return;
    }

    modelQuickList.innerHTML = '';
    for (const m of filtered) {
      const isCurrent = m.id.toLowerCase() === currentModel;
      const target = m.target || (isLocalProviderName(m.provider) ? 'local' : 'cloud');
      const provUpper = (m.provider && (m.provider.toLowerCase() === 'gemini' || m.provider.toLowerCase() === 'google')) ? 'GEMINI' : (m.provider || '').toUpperCase();
      const fitText = m.hardwareFit && m.hardwareFit.mode !== 'simulator'
        ? `${m.hardwareFit.status.toUpperCase()}${m.hardwareFit.estimatedVramGb && m.hardwareFit.mode !== 'cpu' ? ` (~${m.hardwareFit.estimatedVramGb}GB VRAM)` : m.hardwareFit.estimatedRamGb ? ` (~${m.hardwareFit.estimatedRamGb}GB RAM)` : ''}`
        : '';
      const subText = target === 'local'
        ? (fitText || provUpper)
        : provUpper;
      let formatBadge = '';
      if (target === 'local') {
        const rawFmt = String(m.format || '').trim().toLowerCase();
        const descLow = String(m.description || '').toLowerCase();
        const provLow = String(m.provider || '').toLowerCase();
        const fmt =
          rawFmt ||
          (descLow.includes('gguf') ? 'gguf'
            : descLow.includes('nvfp4') ? 'nvfp4'
            : descLow.includes('onnx') ? 'onnx'
            : descLow.includes('mlx') ? 'mlx'
            : descLow.includes('safetensors') ? 'safetensors'
            : provLow === 'ollama' ? 'ollama'
            : provLow === 'lmstudio' ? 'lmstudio'
            : provLow === 'vllm' ? 'vllm'
            : '');
        if (fmt) {
          const label = fmt === 'lmstudio' ? 'LM STUDIO' : fmt.toUpperCase();
          const cls = `dropdown-format-badge fmt-${fmt.replace(/[^a-z0-9_-]/g, '')}`;
          formatBadge = `<span class="${cls}">${escapeHtml(label)}</span>`;
        }
      }
      const item = document.createElement('div');
      item.className = `dropdown-model-item ${isCurrent ? 'current' : ''}`;
      item.innerHTML = `
        <div class="dropdown-item-info">
          <span class="dropdown-item-title">${escapeHtml(m.id)}</span>
          <span class="dropdown-item-sub">${escapeHtml(subText)}</span>
        </div>
        <div class="dropdown-item-badges">
          ${formatBadge}
          ${isCurrent ? '<span class="dropdown-item-pill">ACTIVE</span>' : ''}
        </div>
      `;

      item.addEventListener('click', async () => {
        closeModelDropdown();
        await switchActiveModel(m.provider || 'google', m.id);
      });

      modelQuickList.appendChild(item);
    }
  }

  function formatCompactTokens(count: number): string {
    if (count >= 1000000) return `${(count / 1000000).toFixed(2).replace(/\.?0+$/, '')}M`;
    if (count >= 1000) return `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k`;
    return count.toLocaleString();
  }

  function updateModelUsageBar() {
    if (!modelUsageBar) return;

    const currentModelId = ((inputModelTag && inputModelTag.textContent) || (topLoadedModel && topLoadedModel.textContent) || 'local').trim();
    const modelLower = currentModelId.toLowerCase();
    const modelMeta =
      (cachedModels || []).find((m: any) => m.id && m.id.toLowerCase() === modelLower) ||
      (MODEL_LIMITS_MAP as Record<string, any>)[modelLower] ||
      {};

    const inputLimit =
      modelMeta.inputTokenLimit ||
      modelMeta.input ||
      serverContextUsage?.contextLimit ||
      128000;
    const modelDisplayName = modelMeta.displayName || modelMeta.name || currentModelId;

    // Live draft & staged attachments token estimate
    let draftChars = 0;
    if (promptInput) {
      draftChars += (promptInput.value || '').length;
    }
    const attachedFiles = getAttachedFiles();
    let imageAttachmentTokens = 0;
    if (Array.isArray(attachedFiles)) {
      attachedFiles.forEach((f) => {
        if (f.isImage) {
          imageAttachmentTokens += 258;
        } else {
          draftChars += (f.content || '').length;
        }
      });
    }
    const draftTokens = (draftChars > 0 ? Math.ceil(draftChars / 4) : 0) + imageAttachmentTokens;

    // Prefer accurate backend context telemetry (provider API usage or BPE tokenizer over system + tools + history).
    // Fall back to clean message text only when backend telemetry has not arrived yet.
    let baseTokens = 0;
    let sourceLabel = 'Estimate';
    let isLiveProvider = false;

    if (serverContextUsage) {
      baseTokens = Math.max(0, Math.round(serverContextUsage.usedTokens || 0));
      if (serverContextUsage.source === 'provider') {
        sourceLabel = 'Provider API';
        isLiveProvider = true;
      } else if (serverContextUsage.source === 'bpe') {
        sourceLabel = 'BPE Tokenizer';
      } else {
        sourceLabel = 'Ready';
      }
    } else if (messagesContainer) {
      let domChars = 0;
      const agentAnswers = messagesContainer.querySelectorAll('.message-row.agent-msg .final-markdown-response');
      agentAnswers.forEach((el) => {
        domChars += (el.textContent || '').length;
      });
      const userBubbles = messagesContainer.querySelectorAll('.message-row.user-msg .msg-bubble > div:not(.msg-attachments-wrap)');
      userBubbles.forEach((el) => {
        domChars += (el.textContent || '').length;
      });
      baseTokens = domChars > 0 ? Math.ceil(domChars / 4) : 0;
    }

    const usedTokens = baseTokens + draftTokens;
    const pct = inputLimit > 0 ? Math.min(100, (usedTokens / inputLimit) * 100) : 0;
    const remainingTokens = Math.max(0, inputLimit - usedTokens);
    const stateClass = pct >= 90 ? 'danger' : pct >= 70 ? 'warning' : usedTokens === 0 ? 'idle' : 'healthy';

    if (usageModelLabel) {
      usageModelLabel.textContent = modelDisplayName;
    }

    if (usageTokensCounter) {
      const formattedUsed = formatCompactTokens(usedTokens);
      const formattedLimit = formatTokens(inputLimit);
      usageTokensCounter.innerHTML = `<span class="usage-tokens-used">${escapeHtml(formattedUsed)}</span><span class="usage-tokens-sep">/</span><span>${escapeHtml(formattedLimit)} tokens</span>`;
    }

    if (usageDraftBadge) {
      if (draftTokens > 0) {
        usageDraftBadge.textContent = `+${formatCompactTokens(draftTokens)} draft`;
        usageDraftBadge.hidden = false;
      } else {
        usageDraftBadge.hidden = true;
      }
    }

    if (usageSourceBadge) {
      if (usedTokens > 0 && serverContextUsage && serverContextUsage.source !== 'idle') {
        usageSourceBadge.textContent = isLiveProvider ? 'LIVE' : 'BPE';
        usageSourceBadge.classList.toggle('live', isLiveProvider);
        usageSourceBadge.hidden = false;
      } else {
        usageSourceBadge.hidden = true;
      }
    }

    if (usageStatusDot) {
      usageStatusDot.classList.remove('idle', 'warning', 'danger');
      if (stateClass !== 'healthy') {
        usageStatusDot.classList.add(stateClass);
      }
    }

    if (usagePctBadge) {
      usagePctBadge.textContent = (pct < 0.1 && usedTokens > 0) ? '<0.1%' : `${pct.toFixed(1)}%`;
      usagePctBadge.classList.remove('warning', 'danger');
      if (stateClass === 'warning' || stateClass === 'danger') {
        usagePctBadge.classList.add(stateClass);
      }
    }

    if (usageLimitLabel) {
      usageLimitLabel.textContent = `${formatTokens(inputLimit)} window`;
    }

    if (usageRingArc) {
      const ringPct = usedTokens > 0 ? Math.max(pct, 2.5) : 0;
      const offset = RING_CIRCUMFERENCE * (1 - ringPct / 100);
      usageRingArc.setAttribute('stroke-dashoffset', offset.toFixed(2));
      usageRingArc.classList.remove('idle', 'warning', 'danger');
      if (stateClass !== 'healthy') {
        usageRingArc.classList.add(stateClass);
      }
    }

    if (usageProgressFill) {
      const fillPct = usedTokens > 0 ? Math.max(pct, 1) : 0;
      usageProgressFill.style.width = `${fillPct}%`;

      usageProgressFill.classList.remove('warning', 'danger');
      if (stateClass === 'danger') {
        usageProgressFill.classList.add('danger');
      } else if (stateClass === 'warning') {
        usageProgressFill.classList.add('warning');
      }
    }

    if (usagePopoverRows) {
      const historyTok = serverContextUsage?.historyTokens ?? baseTokens;
      const overheadTok = serverContextUsage?.overheadTokens ?? 0;
      const sessionTotal = serverContextUsage?.sessionTotalTokens ?? 0;
      const rows: string[] = [
        `<div class="usage-popover-row"><span>Model</span><span class="val">${escapeHtml(modelDisplayName)}</span></div>`,
        `<div class="usage-popover-row"><span>Conversation history</span><span class="val">${historyTok.toLocaleString()} tok</span></div>`
      ];
      if (overheadTok > 0) {
        rows.push(`<div class="usage-popover-row"><span>System prompt &amp; tools</span><span class="val">${overheadTok.toLocaleString()} tok</span></div>`);
      }
      if (draftTokens > 0) {
        rows.push(`<div class="usage-popover-row"><span>Pending draft &amp; files</span><span class="val">+${draftTokens.toLocaleString()} tok</span></div>`);
      }
      rows.push(`<div class="usage-popover-row"><span>Remaining headroom</span><span class="val">${remainingTokens.toLocaleString()} tok</span></div>`);
      rows.push(`<div class="usage-popover-row subtle"><span>Source</span><span class="val">${escapeHtml(sourceLabel)}</span></div>`);
      if (sessionTotal > 0) {
        rows.push(`<div class="usage-popover-row"><span>Session cumulative</span><span class="val">${sessionTotal.toLocaleString()} tok</span></div>`);
      }
      usagePopoverRows.innerHTML = rows.join('');
    }
  }

  async function fetchModels() {
    try {
      const res = await fetch('/api/models');
      const data = await res.json();
      if (data.hardware) {
        cachedHardware = data.hardware;
      }
      if (data.success && Array.isArray(data.models)) {
        cachedModels = data.models
          .filter((m: any) => {
            const p = String(m.provider || '').toLowerCase();
            const id = String(m.id || '').toLowerCase();
            return p !== 'mock' && !/^mock-(?:v1|turbo|reasoning)$/.test(id);
          })
          .map((m: any) => {
            const id = m.id;
            const displayName = m.displayName || id;
            let provider = m.provider || data.provider || 'gemini';
            if (provider.toLowerCase() === 'google') provider = 'gemini';
            const target = m.target || (isLocalProviderName(provider) ? 'local' : 'cloud');
            return {
              ...m,
              id,
              displayName,
              provider,
              target
            };
          });
      }
    } catch (_) { }
    updateModelUsageBar();
    return cachedModels;
  }

  async function switchActiveModel(provider: string, model: string) {
    try {
      const activeSid = (document.getElementById('topbarSessionTag')?.textContent || '').trim() || undefined;
      const res = await fetch('/api/provider', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, model, ...(activeSid ? { sessionId: activeSid } : {}) })
      });
      if (res.ok) {
        const data = await res.json();
        if (isLocalProviderName(data.provider || provider) && (data.model || model)) {
          try {
            localStorage.setItem('omega.lastLocalModel', JSON.stringify({
              provider: data.provider || provider,
              id: data.model || model
            }));
          } catch (_) { }
        }
        applyStatusToUI(data);
        if (getActiveTab() === 'models') renderFullModelsGrid();
      } else {
        const errData = await res.json().catch(() => ({}));
        alert(errData.error || `Failed to switch model to ${model}`);
      }
    } catch (e: any) {
      alert(`Failed to switch model: ${e?.message || e}`);
    }
  }

  async function loadModels() {
    await fetchModels();
    renderFullModelsGrid();
    renderLegacyModelsTable();
  }

  function renderHardwareBanner() {
    if (!modelsHardwareBanner) return;
    if (!cachedHardware) {
      modelsHardwareBanner.hidden = true;
      return;
    }
    const hw = cachedHardware;
    const badgeClass = hw.hasGpu ? 'hw-gpu' : 'hw-cpu';
    const accel = String(hw.accelerator || (hw.hasGpu ? 'gpu' : 'cpu')).toUpperCase();
    const ramRounded = hw.totalRamGb ? Math.round(hw.totalRamGb) : 0;
    const badgeText = hw.hasGpu
      ? (hw.unifiedMemory ? `${accel} · ${hw.totalVramGb} GB UNIFIED` : `${accel} · ${hw.totalVramGb} GB VRAM`)
      : `CPU ONLY · ${ramRounded} GB RAM`;

    const details = hw.hasGpu
      ? [
          Array.isArray(hw.gpuNames) && hw.gpuNames.length > 0 ? hw.gpuNames.join(', ') : hw.cpuModel,
          ramRounded ? `${ramRounded} GB RAM` : '',
          hw.logicalCores ? `${hw.logicalCores} Threads` : ''
        ].filter(Boolean).join(' · ')
      : [
          hw.cpuModel || 'Host CPU',
          hw.logicalCores ? `${hw.logicalCores} Threads` : ''
        ].filter(Boolean).join(' · ');

    const fmtUpper = String(hw.recommendedFormat || 'gguf').toUpperCase();
    const budgetText = hw.safeModelBudgetGb ? ` · Safe budget: <b>~${escapeHtml(String(hw.safeModelBudgetGb))} GB</b>` : '';
    const quantText = hw.recommendedQuant ? ` · Quant: <b>${escapeHtml(String(hw.recommendedQuant))}</b>` : '';

    modelsHardwareBanner.hidden = false;
    modelsHardwareBanner.innerHTML = `
      <div class="models-hw-left">
        <span class="models-hw-badge ${badgeClass}">${escapeHtml(badgeText)}</span>
        <span class="models-hw-summary">${escapeHtml(details)}</span>
      </div>
      <div class="models-hw-right">
        <span class="models-hw-meta">Format: <b>${escapeHtml(fmtUpper)}</b>${quantText}${budgetText} · Max: <b>~${escapeHtml(String(hw.recommendedMaxParamsB))}B</b></span>
      </div>
    `;
  }

  async function runHfRepoCheck() {
    if (!hfAdvisorInput || !hfAdvisorResults) return;
    const repo = (hfAdvisorInput.value || '').trim();
    if (!repo) {
      hfAdvisorResults.hidden = true;
      hfAdvisorResults.innerHTML = '';
      return;
    }
    if (hfAdvisorBtn) {
      hfAdvisorBtn.disabled = true;
      hfAdvisorBtn.textContent = 'Checking...';
    }
    hfAdvisorResults.hidden = false;
    hfAdvisorResults.innerHTML = '<div class="hf-advisor-loading">Inspecting Hugging Face repository files against your hardware...</div>';

    try {
      const res = await fetch(`/api/models/recommend?repo=${encodeURIComponent(repo)}`);
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to inspect repository');
      }

      const top = data.topPick;
      const verdictCls = (v: string) =>
        v === 'best' ? 'verdict-best' : v === 'fits' ? 'verdict-fits' : v === 'tight' || v === 'cpu-offload' ? 'verdict-warn' : 'verdict-bad';

      const isGgufOnly =
        Array.isArray(data.candidates) &&
        data.candidates.length > 0 &&
        data.candidates.every((c: any) => c.format === 'gguf');
      const cliCmd = isGgufOnly
        ? `om recommend ${data.repoId}`
        : `om run hf:${data.repoId}`;

      const topHtml = top
        ? `
          <div class="hf-advisor-top">
            <div class="hf-advisor-top-head">
              <span class="hf-advisor-top-title">Top Pick: <b>${escapeHtml(top.displayName)}</b></span>
              <span class="hf-verdict-pill ${verdictCls(top.verdict)}">${escapeHtml(top.verdictLabel)} · ${escapeHtml(String(top.score))}/100</span>
            </div>
            <div class="hf-advisor-top-meta">
              Format: <b>${escapeHtml(String(top.format || '').toUpperCase())}</b> · Quant: <b>${escapeHtml(top.quant)}</b> · Size: <b>${escapeHtml(String(top.sizeGb))} GB</b>${data.isTrustedUploader ? ' · <span class="hf-trusted-tag">Trusted Uploader</span>' : ''}
            </div>
            ${Array.isArray(top.reasons) && top.reasons.length ? `<ul class="hf-advisor-notes">${top.reasons.map((r: string) => `<li class="hf-note-ok">${escapeHtml(r)}</li>`).join('')}</ul>` : ''}
            ${Array.isArray(top.warnings) && top.warnings.length ? `<ul class="hf-advisor-notes">${top.warnings.map((w: string) => `<li class="hf-note-warn">${escapeHtml(w)}</li>`).join('')}</ul>` : ''}
            <div class="hf-advisor-actions">
              ${!isGgufOnly ? `<button type="button" class="btn-xs primary-xs" id="hfPullLaunchBtn">Pull &amp; Launch Local</button>` : ''}
              <button type="button" class="btn-xs ghost-xs" id="hfRunCloudBtn">Run via HF Cloud</button>
              <button type="button" class="btn-xs ghost-xs" id="hfCopyCmdBtn" data-cmd="${escapeHtml(cliCmd)}">Copy CLI Command</button>
              <a class="btn-xs ghost-xs hf-external-link" href="https://huggingface.co/${encodeURI(data.repoId)}" target="_blank" rel="noopener noreferrer">Open on HF ↗</a>
            </div>
            <div class="hf-advisor-status" id="hfPullStatus" hidden></div>
          </div>
        `
        : '';

      const rowsHtml = Array.isArray(data.candidates) && data.candidates.length > 0
        ? `
          <div class="hf-advisor-list">
            ${data.candidates.slice(0, 8).map((c: any) => `
              <div class="hf-advisor-item">
                <span class="hf-advisor-item-name">${escapeHtml(c.displayName)}</span>
                <span class="hf-advisor-item-meta">${escapeHtml(String(c.format || '').toUpperCase())} · ${escapeHtml(c.quant)} · ${escapeHtml(String(c.sizeGb))} GB</span>
                <span class="hf-verdict-pill ${verdictCls(c.verdict)}">${escapeHtml(c.verdictLabel)}</span>
              </div>
            `).join('')}
          </div>
        `
        : '';

      const advHtml = Array.isArray(data.advisories) && data.advisories.length > 0
        ? `<div class="hf-advisor-advisories">${data.advisories.map((a: string) => `<div class="hf-advisor-advisory">${escapeHtml(a)}</div>`).join('')}</div>`
        : '';

      hfAdvisorResults.innerHTML = `${topHtml}${rowsHtml}${advHtml}` || '<div class="hf-advisor-loading">No weight files found in this repository.</div>';

      // Wire one-click Pull & Launch / Cloud / Copy buttons
      const pullBtn = hfAdvisorResults.querySelector('#hfPullLaunchBtn') as HTMLButtonElement | null;
      const cloudBtn = hfAdvisorResults.querySelector('#hfRunCloudBtn') as HTMLButtonElement | null;
      const copyBtn = hfAdvisorResults.querySelector('#hfCopyCmdBtn') as HTMLButtonElement | null;
      const statusEl = hfAdvisorResults.querySelector('#hfPullStatus') as HTMLElement | null;

      const triggerPullOrLaunch = async (mode: 'local' | 'cloud', btn: HTMLButtonElement) => {
        const origLabel = btn.textContent || '';
        btn.disabled = true;
        if (pullBtn) pullBtn.disabled = true;
        if (cloudBtn) cloudBtn.disabled = true;
        btn.textContent = mode === 'local' ? 'Pulling & Activating...' : 'Activating...';
        if (statusEl) {
          statusEl.hidden = false;
          statusEl.className = 'hf-advisor-status';
          statusEl.textContent =
            mode === 'local'
              ? `Downloading ${data.repoId} into OMega local cache (reuses cached files automatically)...`
              : `Switching active model to ${data.repoId} via Hugging Face Cloud Router...`;
        }
        try {
          const pullRes = await fetch('/api/models/pull', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ repo: data.repoId, mode, activate: true })
          });
          const pullData = await pullRes.json();
          if (!pullRes.ok || !pullData.success) {
            throw new Error(pullData.error || 'Failed to launch model');
          }
          applyStatusToUI(pullData);
          await loadModels();
          if (statusEl) {
            statusEl.hidden = false;
            statusEl.className = 'hf-advisor-status is-ok';
            statusEl.textContent =
              mode === 'local'
                ? `✓ Active locally: ${pullData.id}${pullData.reusedExisting ? ' (reused local cache)' : ` (${pullData.downloadedCount} file(s) downloaded)`}`
                : `✓ Active via Hugging Face Cloud: ${pullData.model}`;
          }
        } catch (err: any) {
          if (statusEl) {
            statusEl.hidden = false;
            statusEl.className = 'hf-advisor-status is-err';
            statusEl.textContent = err?.message || 'Failed to pull/launch model';
          }
        } finally {
          btn.textContent = origLabel;
          if (pullBtn) pullBtn.disabled = false;
          if (cloudBtn) cloudBtn.disabled = false;
        }
      };

      if (pullBtn) {
        pullBtn.addEventListener('click', () => {
          void triggerPullOrLaunch('local', pullBtn);
        });
      }
      if (cloudBtn) {
        cloudBtn.addEventListener('click', () => {
          void triggerPullOrLaunch('cloud', cloudBtn);
        });
      }
      if (copyBtn) {
        copyBtn.addEventListener('click', async () => {
          const cmd = copyBtn.dataset.cmd || cliCmd;
          try {
            if (navigator.clipboard?.writeText) {
              await navigator.clipboard.writeText(cmd);
            }
            const prev = copyBtn.textContent;
            copyBtn.textContent = 'Copied!';
            setTimeout(() => {
              copyBtn.textContent = prev || 'Copy CLI Command';
            }, 1500);
          } catch (_) { }
        });
      }
    } catch (err: any) {
      hfAdvisorResults.innerHTML = `<div class="hf-advisor-error">${escapeHtml(err?.message || 'Failed to inspect Hugging Face repo')}</div>`;
    } finally {
      if (hfAdvisorBtn) {
        hfAdvisorBtn.disabled = false;
        hfAdvisorBtn.textContent = 'Check Fit';
      }
    }
  }

  function renderFullModelsGrid() {
    if (!fullModelsGrid) return;
    renderHardwareBanner();
    const query = (modelsFilterInput?.value || '').trim().toLowerCase();
    const activeModel = (topLoadedModel.textContent || '').trim().toLowerCase();

    const filtered = cachedModels.filter((m) => {
      const p = (m.provider || 'gemini').toLowerCase();
      const target = m.target || (isLocalProviderName(p) ? 'local' : 'cloud');
      const provMatch = currentProviderFilter === 'all' || (
        (currentProviderFilter === 'local' && target === 'local') ||
        p === currentProviderFilter.toLowerCase() ||
        ((currentProviderFilter === 'gemini' || currentProviderFilter === 'google') && (p === 'gemini' || p === 'google'))
      );
      if (!provMatch) return false;
      if (!query) return true;
      return (
        m.id.toLowerCase().includes(query) ||
        (m.displayName && m.displayName.toLowerCase().includes(query)) ||
        (m.description && m.description.toLowerCase().includes(query))
      );
    });

    if (filtered.length === 0) {
      fullModelsGrid.innerHTML = `
        <div style="grid-column: 1 / -1; text-align: center; padding: 40px; color: var(--text-muted);">
          No models matching your search filter.
        </div>
      `;
      return;
    }

    fullModelsGrid.innerHTML = '';
    for (const m of filtered) {
      const isCurrent = m.id.toLowerCase() === activeModel;
      const card = document.createElement('div');
      card.className = `model-card-lm ${isCurrent ? 'is-active-model' : ''}`;
      card.innerHTML = renderModelCardHtml(m, isCurrent);

      const btn = card.querySelector('.btn-load-model');
      if (!isCurrent && btn) {
        btn.addEventListener('click', async () => {
          btn.textContent = 'Loading...';
          await switchActiveModel(m.provider || 'google', m.id);
        });
      }

      fullModelsGrid.appendChild(card);
    }
  }

  function renderLegacyModelsTable() {
    if (!modelsTable) return;
    const activeModel = (topLoadedModel.textContent || '').trim().toLowerCase();
    modelsTable.innerHTML = '';
    for (const m of cachedModels) {
      const isCurrent = m.id.toLowerCase() === activeModel;
      const row = document.createElement('div');
      row.className = 'config-row';
      row.innerHTML = `
        <span class="config-key" style="color: var(--accent-amber); font-weight: 600;">
          ${escapeHtml(m.id)} ${isCurrent ? '<span style="color:var(--accent-green);">[ACTIVE]</span>' : ''}
        </span>
        <span class="config-val" style="font-size: 0.85rem; color: var(--text-secondary);">
          ${escapeHtml(m.displayName || m.id)}
        </span>
      `;
      modelsTable.appendChild(row);
    }
  }

  // Event listeners
  if (dropdownScopeTabs) {
    dropdownScopeTabs.querySelectorAll<HTMLElement>('.dropdown-scope-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        setDropdownScope(btn.dataset.scope || 'all');
      });
    });
  }

  if (inputModelSelectorBtn) {
    inputModelSelectorBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleModelDropdown();
    });
  }

  dropdownCloseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeModelDropdown();
  });

  document.addEventListener('click', (e) => {
    const target = e.target as Node;
    if (!modelDropdownMenu.contains(target) && (!inputModelSelectorBtn || !inputModelSelectorBtn.contains(target))) {
      closeModelDropdown();
    }
  });

  modelQuickSearchInput.addEventListener('input', () => {
    renderQuickModelList(cachedModels);
  });

  if (usageModelLabel) {
    usageModelLabel.addEventListener('click', () => {
      toggleModelDropdown();
    });
  }

  if (hfAdvisorBtn) {
    hfAdvisorBtn.addEventListener('click', () => {
      void runHfRepoCheck();
    });
  }

  if (hfAdvisorInput) {
    hfAdvisorInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void runHfRepoCheck();
      }
    });
  }

  if (modelsFilterInput) {
    modelsFilterInput.addEventListener('input', renderFullModelsGrid);
  }

  providerFilterPills.forEach((pill) => {
    pill.addEventListener('click', () => {
      providerFilterPills.forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      currentProviderFilter = pill.dataset.provider || 'all';
      renderFullModelsGrid();
    });
  });

  return {
    toggleModelDropdown,
    closeModelDropdown,
    loadModels,
    renderFullModelsGrid,
    updateModelUsageBar,
    setServerContextUsage
  };
}
