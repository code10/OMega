import { bindCollapsibleToggle, escapeHtml, formatMarkdown, formatRelativeDateTime, formatStreamingMarkdown, formatTokens } from './utils.js';

export interface TraceRendererDeps {
  messagesContainer: HTMLElement;
  topLoadedModel: HTMLElement | null;
  inputModelTag: HTMLElement | null;
  updateModelUsageBar: () => void;
}

export interface StreamState {
  thoughts: Array<{ step: number; content: string }>;
  tools: Array<{ id: string; name: string; args: any; status: string; durationMs?: number; result?: any }>;
  fallbacks: any[];
  streamBuffer?: string;
  streamEl?: HTMLElement | null;
  streamRafId?: number | null;
}

const UI_READ_ONLY_TOOLS = new Set([
  'read_file', 'list_dir', 'search_files', 'file_outline', 'go_to_definition',
  'find_references', 'get_diagnostics', 'get_workspace_diagnostics', 'repo_map',
  'git_status', 'git_diff', 'read_memory', 'search_memory', 'get_system_info',
  'get_current_time', 'list_models', 'search_web', 'fetch_page', 'clipboard_read',
  'pdf_read', 'screen_capture', 'list_windows', 'browser_inspect', 'terminal_read', 'terminal_list'
]);
const UI_WRITE_PATH_TOOLS = new Set(['write_file', 'patch_file', 'delete_file', 'move_file', 'markdown_to_pdf']);

function classifyToolUi(name: string, args?: Record<string, any>): { cls: 'read_only' | 'write_path' | 'side_effecting'; label: string; badgeClass: string } {
  if (name === 'http_request') {
    const method = String(args?.method || 'GET').toUpperCase().trim();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return { cls: 'read_only', label: 'READ', badgeClass: 'om-badge-read' };
    }
    return { cls: 'side_effecting', label: 'SIDE-EFFECT', badgeClass: 'om-badge-effect' };
  }
  if (UI_READ_ONLY_TOOLS.has(name)) return { cls: 'read_only', label: 'READ', badgeClass: 'om-badge-read' };
  if (UI_WRITE_PATH_TOOLS.has(name)) return { cls: 'write_path', label: 'WRITE', badgeClass: 'om-badge-write' };
  return { cls: 'side_effecting', label: 'SIDE-EFFECT', badgeClass: 'om-badge-effect' };
}

function summarizeToolTarget(args?: Record<string, any>): string {
  if (!args || typeof args !== 'object') return '';
  const candidate = args.path || args.from || args.command || args.query || args.url || args.sessionId || args.task || '';
  if (!candidate) return '';
  const str = String(candidate).replace(/\s+/g, ' ').trim();
  return str.length > 72 ? `${str.slice(0, 72)}…` : str;
}

function formatCompactJson(val: unknown): string {
  try {
    const raw = typeof val === 'string' ? val : JSON.stringify(val ?? {}, null, 2);
    return raw.length > 6000 ? `${raw.slice(0, 6000)}\n… [truncated ${raw.length - 6000} chars]` : raw;
  } catch {
    return String(val ?? '');
  }
}

export function initTraceRenderer(deps: TraceRendererDeps) {
  const { messagesContainer, topLoadedModel, inputModelTag, updateModelUsageBar } = deps;
  const jumpBottomBtn = document.getElementById('scrollToBottomBtn') as HTMLButtonElement | null;

  function isNearBottom(thresholdPx = 96): boolean {
    const distance = messagesContainer.scrollHeight - messagesContainer.scrollTop - messagesContainer.clientHeight;
    return distance <= thresholdPx;
  }

  function updateJumpBottomBtn() {
    if (!jumpBottomBtn) return;
    const show = !isNearBottom(140) && messagesContainer.scrollHeight > messagesContainer.clientHeight + 160;
    jumpBottomBtn.hidden = !show;
  }

  messagesContainer.addEventListener('scroll', updateJumpBottomBtn, { passive: true });
  jumpBottomBtn?.addEventListener('click', () => {
    messagesContainer.scrollTo({ top: messagesContainer.scrollHeight, behavior: 'smooth' });
    jumpBottomBtn.hidden = true;
  });

  // Delegated one-click copy handler for all Markdown code blocks (live + session history)
  messagesContainer.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement | null;
    const copyBtn = target?.closest?.('[data-copy-code]') as HTMLButtonElement | null;
    if (!copyBtn) return;
    const codeEl = copyBtn.closest('.md-code-block')?.querySelector('pre code');
    const codeText = codeEl?.textContent || '';
    if (!codeText) return;
    void navigator.clipboard?.writeText(codeText).then(() => {
      copyBtn.textContent = 'Copied';
      copyBtn.classList.add('copied');
      window.setTimeout(() => {
        copyBtn.textContent = 'Copy';
        copyBtn.classList.remove('copied');
      }, 1400);
    }).catch(() => {});
  });

  function scrollToBottom(force = false) {
    if (force || isNearBottom()) {
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
      if (jumpBottomBtn) jumpBottomBtn.hidden = true;
    } else {
      updateJumpBottomBtn();
    }
  }

  function appendCopyAction(parentEl: HTMLElement, getTextFn: () => string, timestamp: number | string = Date.now()) {
    if (!parentEl) return;
    const ts = timestamp ? new Date(timestamp).getTime() : Date.now();
    const resolvedTs = Number.isFinite(ts) ? ts : Date.now();
    const actionsRow = document.createElement('div');
    actionsRow.className = 'msg-actions-row';

    const timeLabel = document.createElement('span');
    timeLabel.className = 'msg-time-label';
    const timeDate = new Date(resolvedTs);
    timeLabel.textContent = formatRelativeDateTime(timeDate);
    timeLabel.title = timeDate.toLocaleString();

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'msg-copy-btn';
    copyBtn.title = 'Copy text';
    copyBtn.setAttribute('aria-label', 'Copy text');
    const copySvg = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
    const checkSvg = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
    copyBtn.innerHTML = copySvg;

    copyBtn.addEventListener('click', async () => {
      const textToCopy = String(typeof getTextFn === 'function' ? getTextFn() : '');
      if (!textToCopy) return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(textToCopy);
        } else {
          const ta = document.createElement('textarea');
          ta.value = textToCopy;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        copyBtn.innerHTML = checkSvg;
        copyBtn.classList.add('copied');
        copyBtn.title = 'Copied!';
        setTimeout(() => {
          copyBtn.innerHTML = copySvg;
          copyBtn.classList.remove('copied');
          copyBtn.title = 'Copy text';
        }, 1500);
      } catch (_) { }
    });

    actionsRow.appendChild(timeLabel);
    actionsRow.appendChild(copyBtn);
    parentEl.appendChild(actionsRow);
  }

  function appendUserMessage(text: string, attachments: any[] = [], timestamp: number | string = Date.now()) {
    const row = document.createElement('div');
    row.className = 'message-row user-msg';
    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';

    if (attachments && attachments.length > 0) {
      const attWrap = document.createElement('div');
      attWrap.className = 'msg-attachments-wrap';
      attWrap.style.cssText = 'display:flex; flex-wrap:wrap; gap:6px; margin-bottom:8px;';
      attachments.forEach((att) => {
        const chip = document.createElement('span');
        chip.style.cssText = 'display:inline-flex; align-items:center; gap:5px; font-size:0.72rem; padding:3px 8px; border-radius:6px; background:rgba(242,236,224,0.08); border:1px solid rgba(242,236,224,0.15); font-family:var(--font-mono); color:var(--text-primary);';
        const iconSvg = att.isFolder
          ? '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>'
          : '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"></path><polyline points="13 2 13 9 20 9"></polyline></svg>';
        chip.innerHTML = `<span style="display:inline-flex;align-items:center;">${iconSvg}</span> <span>${escapeHtml(att.name)}</span>`;
        attWrap.appendChild(chip);
      });
      bubble.appendChild(attWrap);
    }

    if (text) {
      const textSpan = document.createElement('div');
      textSpan.textContent = text;
      bubble.appendChild(textSpan);
    }

    row.appendChild(bubble);
    if (text) {
      appendCopyAction(row, () => text, timestamp);
    }
    messagesContainer.appendChild(row);
    scrollToBottom(true);
  }

  function createAgentMessageContainer(modelName?: string) {
    const row = document.createElement('div');
    row.className = 'message-row agent-msg';
    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';

    const resolvedModel =
      (modelName && modelName !== 'unknown' ? modelName : '') ||
      (topLoadedModel && topLoadedModel.textContent) ||
      (inputModelTag && inputModelTag.textContent) ||
      'OM Agent';

    const header = document.createElement('div');
    header.className = 'agent-header-row';
    header.innerHTML = `
      <span class="agent-header-chip">${escapeHtml(resolvedModel)}</span>
    `;
    bubble.appendChild(header);

    row.appendChild(bubble);
    return { row, bubble };
  }

  function handleAgentEvent(
    event: string,
    data: any,
    container: HTMLElement,
    runningBadge: HTMLElement,
    streamState: StreamState = { thoughts: [], tools: [], fallbacks: [] }
  ) {
    if (!streamState.fallbacks) streamState.fallbacks = [];

    let liveTraceWrap = container.querySelector('.live-trace-wrap');
    if (!liveTraceWrap && (event === 'fallback' || event === 'tool_start')) {
      liveTraceWrap = document.createElement('div');
      liveTraceWrap.className = 'live-trace-wrap';
      if (runningBadge && runningBadge.parentNode === container) {
        container.insertBefore(liveTraceWrap, runningBadge);
      } else {
        container.appendChild(liveTraceWrap);
      }
    }

    if (event === 'step_start') {
      const badgeText = runningBadge ? runningBadge.querySelector('.running-status-text') : null;
      if (badgeText) {
        badgeText.textContent = data.step > 1 ? 'Reasoning...' : 'Thinking...';
      }
      return;
    }

    if (event === 'retry') {
      const badgeText = runningBadge ? runningBadge.querySelector('.running-status-text') : null;
      if (badgeText) badgeText.textContent = `Retrying (${data.attempt}/${data.maxRetries})...`;
      return;
    }

    if (event === 'fallback') {
      streamState.fallbacks.push(data);
      const badgeText = runningBadge ? runningBadge.querySelector('.running-status-text') : null;
      if (badgeText) badgeText.textContent = `Handed off to ${data.toProvider} (${data.toModel})...`;
      if (liveTraceWrap) {
        const fbPill = document.createElement('div');
        fbPill.className = 'fallback-trace-banner';
        fbPill.innerHTML = `⇄ <strong>Model Failover:</strong> Handed off from <code>${escapeHtml(data.fromModel)}</code> to <code>${escapeHtml(data.toModel)}</code> (${escapeHtml(data.reasonType || 'failover')})`;
        liveTraceWrap.appendChild(fbPill);
      }
      return;
    }

    if (event === 'thought' && data.content) {
      streamState.thoughts.push({ step: data.step, content: data.content });
      const badgeText = runningBadge ? runningBadge.querySelector('.running-status-text') : null;
      if (badgeText) badgeText.textContent = `Step ${data.step || 1} — Reasoning...`;
      return;
    }

    if (event === 'token') {
      const chunk = typeof data === 'string' ? data : String(data?.token ?? '');
      if (!chunk) return;
      streamState.streamBuffer = (streamState.streamBuffer || '') + chunk;
      if (!streamState.streamEl) {
        const liveEl = document.createElement('div');
        liveEl.className = 'final-markdown-response streaming-markdown-live';
        if (runningBadge && runningBadge.parentNode === container) {
          container.insertBefore(liveEl, runningBadge);
        } else {
          container.appendChild(liveEl);
        }
        streamState.streamEl = liveEl;
      }
      if (!streamState.streamRafId) {
        streamState.streamRafId = window.requestAnimationFrame(() => {
          streamState.streamRafId = null;
          if (streamState.streamEl && streamState.streamBuffer) {
            streamState.streamEl.innerHTML = formatStreamingMarkdown(streamState.streamBuffer);
            scrollToBottom();
          }
        });
      }
      return;
    }

    if (event === 'tool_start') {
      if (streamState.streamRafId) {
        window.cancelAnimationFrame(streamState.streamRafId);
        streamState.streamRafId = null;
      }
      if (streamState.streamEl) {
        streamState.streamEl.remove();
        streamState.streamEl = null;
      }
      streamState.streamBuffer = '';
      const toolEntry = { id: data.id, name: data.name, args: data.args, status: 'running' };
      streamState.tools.push(toolEntry);
      const badgeText = runningBadge ? runningBadge.querySelector('.running-status-text') : null;
      if (badgeText) badgeText.textContent = `Executing tool: ${data.name}...`;
      if (liveTraceWrap) {
        const effect = classifyToolUi(String(data.name || ''), data.args);
        const targetText = summarizeToolTarget(data.args);
        const inputStr = formatCompactJson(data.args || {});
        const card = document.createElement('details');
        card.className = 'om-tool-card';
        card.dataset.toolId = String(data.id || '');
        card.dataset.status = 'running';
        card.dataset.effect = effect.cls;
        card.innerHTML = `
          <summary class="om-tool-summary">
            <span class="om-status-dot" aria-label="Running"></span>
            <code class="om-tool-name">${escapeHtml(String(data.name || 'tool'))}</code>
            <span class="om-tool-target" title="${escapeHtml(targetText)}">${escapeHtml(targetText)}</span>
            <span class="om-tool-meta">
              <span class="om-badge ${effect.badgeClass}">${effect.label}</span>
              <span class="om-telemetry om-tool-duration">…</span>
              <span class="om-chevron" aria-hidden="true">▸</span>
            </span>
          </summary>
          <div class="om-tool-body">
            <div class="om-tool-section">
              <div class="om-tool-section-head">
                <span>INPUT PAYLOAD</span>
                <button type="button" class="om-btn-ghost om-btn-xs" data-copy-tool-input>Copy JSON</button>
              </div>
              <pre class="om-code-block"><code>${escapeHtml(inputStr)}</code></pre>
            </div>
            <div class="om-tool-section om-tool-output-section" hidden>
              <div class="om-tool-section-head">
                <span>OUTPUT</span>
                <span class="om-tool-output-actions">
                  <span class="om-telemetry om-tool-output-meta"></span>
                  <button type="button" class="om-btn-ghost om-btn-xs" data-copy-tool-output>Copy</button>
                </span>
              </div>
              <pre class="om-code-block om-tool-output-code"><code></code></pre>
            </div>
          </div>
        `;
        card.querySelector('[data-copy-tool-input]')?.addEventListener('click', (ev) => {
          ev.stopPropagation();
          void navigator.clipboard?.writeText(inputStr);
          const btn = ev.currentTarget as HTMLButtonElement;
          btn.textContent = 'Copied';
          window.setTimeout(() => { btn.textContent = 'Copy JSON'; }, 1200);
        });
        card.querySelector('[data-copy-tool-output]')?.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const outText = card.querySelector('.om-tool-output-code code')?.textContent || '';
          if (!outText) return;
          void navigator.clipboard?.writeText(outText);
          const btn = ev.currentTarget as HTMLButtonElement;
          btn.textContent = 'Copied';
          window.setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
        });
        liveTraceWrap.appendChild(card);
        scrollToBottom();
      }
      return;
    }

    if (event === 'tool_end') {
      const tool = streamState.tools.find((t) => t.id === data.id);
      if (tool) {
        tool.durationMs = data.durationMs;
        tool.result = data.result;
        tool.status = data.result?.success === false ? 'failed' : 'done';
      }
      if (liveTraceWrap) {
        const cards = Array.from(liveTraceWrap.querySelectorAll('.om-tool-card')) as HTMLElement[];
        const card = cards.find((el) => el.dataset.toolId === String(data.id || '')) || cards[cards.length - 1];
        if (card) {
          const failed = data.result?.success === false;
          card.dataset.status = failed ? 'error' : 'success';
          const dot = card.querySelector('.om-status-dot');
          if (dot) dot.setAttribute('aria-label', failed ? 'Failed' : 'Succeeded');
          const durEl = card.querySelector('.om-tool-duration');
          if (durEl) durEl.textContent = typeof data.durationMs === 'number' ? `${data.durationMs}ms` : 'done';
          const outSection = card.querySelector('.om-tool-output-section') as HTMLElement | null;
          const outCode = card.querySelector('.om-tool-output-code code');
          const outMeta = card.querySelector('.om-tool-output-meta');
          if (outSection && outCode) {
            const outStr = formatCompactJson(data.result);
            outCode.textContent = outStr;
            outSection.hidden = false;
            if (outMeta) outMeta.textContent = `${outStr.length} chars`;
          }
        }
      }
      return;
    }

    if (event === 'error') {
      if (streamState.streamRafId) {
        window.cancelAnimationFrame(streamState.streamRafId);
        streamState.streamRafId = null;
      }
      if (streamState.streamEl) {
        streamState.streamEl.classList.remove('streaming-markdown-live');
      }
      if (runningBadge && runningBadge.parentNode) runningBadge.remove();
      const errBox = document.createElement('div');
      errBox.className = 'error-box';
      errBox.style.cssText = 'color: var(--status-danger); margin-top: 8px; padding: 10px; background: var(--tint-danger); border-radius: var(--radius-md); border: 1px solid var(--status-danger); font-size: 0.9rem;';
      errBox.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:6px;"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg><strong>Error:</strong> ${escapeHtml(data.error || 'Agent encountered an error')}`;
      container.appendChild(errBox);
      scrollToBottom();
      return;
    }

    if (event === 'done') {
      if (runningBadge && runningBadge.parentNode) runningBadge.remove();

      const usedModel = data.model || '';
      const firstFallback = (Array.isArray(data.fallbackEvents) && data.fallbackEvents[0]) || (streamState.fallbacks && streamState.fallbacks[0]);
      if (usedModel) {
        const chip = container.querySelector('.agent-header-chip');
        if (chip) chip.textContent = usedModel;
      }

      if (streamState.thoughts.length > 0) {
        const thoughtBox = document.createElement('div');
        thoughtBox.className = 'thought-box collapsed';
        thoughtBox.innerHTML = `
          <div class="thought-header">
            <span class="thought-title"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:5px;"><path d="M12 2a7 7 0 0 1 7 7c0 2.38-1.19 4.47-3 5.74V17a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2v-2.26C6.19 13.47 5 11.38 5 9a7 7 0 0 1 7-7z"></path><line x1="9" y1="21" x2="15" y2="21"></line></svg>Reasoning (${streamState.thoughts.length} step${streamState.thoughts.length > 1 ? 's' : ''})</span>
            <span class="thought-chevron">▶</span>
          </div>
          <div class="thought-body" style="display:none;">
            ${streamState.thoughts.map((t) => `<div class="thought-step-entry"><div class="thought-step-label">Step ${t.step}</div><div class="thought-step-content">${escapeHtml(t.content)}</div></div>`).join('')}
          </div>
        `;

        bindCollapsibleToggle(thoughtBox);

        if (liveTraceWrap) {
          liveTraceWrap.insertBefore(thoughtBox, liveTraceWrap.firstChild);
        } else {
          container.appendChild(thoughtBox);
        }
      }

      if (streamState.streamRafId) {
        window.cancelAnimationFrame(streamState.streamRafId);
        streamState.streamRafId = null;
      }
      const finalText = data.content || streamState.streamBuffer || 'Task completed.';
      if (streamState.streamEl) {
        streamState.streamEl.classList.remove('streaming-markdown-live');
        streamState.streamEl.innerHTML = formatMarkdown(finalText);
        // Move to bottom of bubble if thoughtBox/trace was inserted above
        container.appendChild(streamState.streamEl);
        streamState.streamEl = null;
      } else {
        const answer = document.createElement('div');
        answer.className = 'final-markdown-response';
        answer.innerHTML = formatMarkdown(finalText);
        container.appendChild(answer);
      }
      streamState.streamBuffer = '';

      if (usedModel && firstFallback && firstFallback.fromModel && firstFallback.fromModel !== usedModel) {
        const attrEl = document.createElement('div');
        attrEl.className = 'agent-model-attribution';
        attrEl.style.cssText = 'margin-top: 8px; font-size: 0.72rem; color: var(--text-muted); font-family: var(--font-mono); opacity: 0.85;';
        attrEl.textContent = `Requested: ${firstFallback.fromModel} → Answered by: ${usedModel}`;
        container.appendChild(attrEl);
      }
      appendCopyAction(container, () => data.content || '', data.timestamp);
      const actionsRow = container.querySelector('.msg-actions-row');
      if (actionsRow) {
        const metaParts: string[] = [];
        if (streamState.tools.length > 0) {
          metaParts.push(`${streamState.tools.length} tool${streamState.tools.length === 1 ? '' : 's'}`);
        }
        const totalTok = Number(data.usage?.totalTokens || data.usage?.total_tokens || 0);
        if (totalTok > 0) {
          metaParts.push(`${formatTokens(totalTok)} tok`);
        }
        if (metaParts.length > 0) {
          const pill = document.createElement('span');
          pill.className = 'msg-telemetry-pill';
          pill.textContent = metaParts.join(' · ');
          actionsRow.appendChild(pill);
        }
      }
      scrollToBottom();
      updateModelUsageBar();
    }
  }

  return {
    scrollToBottom,
    appendCopyAction,
    appendUserMessage,
    createAgentMessageContainer,
    handleAgentEvent
  };
}
