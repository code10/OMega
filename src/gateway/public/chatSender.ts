// OM Gateway — Chat Message Submission, Thinking Sphere & SSE Streaming Client
import { escapeHtml, formatBytes } from './utils.js';

export interface ActiveSessionStream {
  sessionId: string;
  userRow: HTMLElement | null;
  agentRow: HTMLElement;
  prompt: string;
  abortController: AbortController;
}

export interface ChatSenderOptions {
  promptInput: HTMLTextAreaElement;
  messagesContainer: HTMLElement;
  inputModelTag: HTMLElement | null;
  metaProvider: HTMLElement | null;
  tempSlider: HTMLInputElement | null;
  activeStreams: Map<string, ActiveSessionStream>;
  getCurrentSessionId: () => string;
  getAttachedFiles: () => Array<Record<string, any>>;
  clearAttachedFiles: () => void;
  getCurrentEffort: () => string;
  getCurrentWorktree: () => boolean;
  stopVoiceIfRecording: () => void;
  renderAttachedChips: () => void;
  updateSendBtnState: () => void;
  clearChatPage: () => Promise<void>;
  resetSession: () => Promise<void>;
  switchTab: (tab: string) => void;
  appendUserMessage: (prompt: string, attachments: Array<Record<string, any>>) => void;
  createAgentMessageContainer: (modelName?: string) => { row: HTMLElement; bubble: HTMLElement };
  scrollToBottom: () => void;
  syncCurrentSessionRunUI: () => void;
  loadSessions: () => Promise<void> | void;
  showApprovalPrompt: (payload: any) => void;
  dismissApprovalPrompt: (id: string) => void;
  handleAgentEvent: (eventName: string, payload: any, bubble: HTMLElement, runningBadge: HTMLElement, streamState: any) => void;
  setServerContextUsage: (usage: any) => void;
}

/**
 * 3D rotating Fibonacci dotted sphere thinking indicator.
 */
function createThinkingSphere(size = 24): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.className = 'thinking-sphere';
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(size * dpr);
  canvas.height = Math.round(size * dpr);
  canvas.style.width = `${size}px`;
  canvas.style.height = `${size}px`;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  const N = 46;
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const points: Array<{ x: number; y: number; z: number }> = [];
  for (let i = 0; i < N; i++) {
    const y = 1 - (i / (N - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = goldenAngle * i;
    points.push({ x: Math.cos(theta) * r, y, z: Math.sin(theta) * r });
  }

  const cx = (size * dpr) / 2;
  const cy = (size * dpr) / 2;
  const radius = size * dpr * 0.41;
  const startTime = performance.now();

  const drawFrame = (now: number) => {
    if (!canvas.isConnected) return;
    const t = (now - startTime) * 0.001;
    const rotY = t * 1.85;
    const rotX = 0.36 + Math.sin(t * 1.05) * 0.14;
    const cosY = Math.cos(rotY);
    const sinY = Math.sin(rotY);
    const cosX = Math.cos(rotX);
    const sinX = Math.sin(rotX);

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const projected: Array<{ sx: number; sy: number; z: number; depth: number }> = [];
    for (const p of points) {
      const x1 = p.x * cosY - p.z * sinY;
      const z1 = p.x * sinY + p.z * cosY;
      const y2 = p.y * cosX - z1 * sinX;
      const z2 = p.y * sinX + z1 * cosX;

      const perspective = 2.5 / (2.5 - z2 * 0.75);
      const sx = cx + x1 * radius * perspective;
      const sy = cy + y2 * radius * perspective;
      const depth = (z2 + 1) * 0.5;
      projected.push({ sx, sy, z: z2, depth });
    }

    projected.sort((a, b) => a.z - b.z);

    for (const pt of projected) {
      const dotR = (0.42 + pt.depth * 0.88) * dpr;
      const alpha = 0.12 + Math.pow(pt.depth, 1.55) * 0.88;
      const rCol = Math.round(30 + pt.depth * 26);
      const gCol = Math.round(58 + pt.depth * 131);
      const bCol = Math.round(138 + pt.depth * 110);
      ctx.fillStyle = `rgba(${rCol}, ${gCol}, ${bCol}, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(pt.sx, pt.sy, dotR, 0, Math.PI * 2);
      ctx.fill();
    }

    requestAnimationFrame(drawFrame);
  };

  requestAnimationFrame(drawFrame);
  return canvas;
}

function renderDiffPanelHtml(diffText: string, wtFiles: any[]): string {
  const raw = String(diffText || '').trim();
  if (!raw) {
    if (!Array.isArray(wtFiles) || wtFiles.length === 0) {
      return '<div class="worktree-diff-line diff-meta">No diff output available.</div>';
    }
    return wtFiles
      .map((f: any) => `<div class="worktree-diff-line diff-meta">${escapeHtml(String(f.status || 'M'))} ${escapeHtml(String(f.path || f))}</div>`)
      .join('');
  }
  const sections = raw.split(/^diff --git /m).filter((s) => s.trim().length > 0);
  return sections
    .map((sec, idx) => {
      const lines = sec.split(/\r?\n/);
      const headerMatch = lines[0]?.match(/^a\/(.+?)\s+b\/(.+)$/);
      const fileName = headerMatch ? headerMatch[2] : (lines.find((l) => l.startsWith('+++ b/'))?.slice(6) || `file-${idx + 1}`);
      let adds = 0;
      let dels = 0;
      const bodyHtml = lines
        .slice(1)
        .map((line) => {
          let cls = 'worktree-diff-line';
          if (line.startsWith('+') && !line.startsWith('+++')) {
            cls += ' diff-add';
            adds++;
          } else if (line.startsWith('-') && !line.startsWith('---')) {
            cls += ' diff-del';
            dels++;
          } else if (line.startsWith('@@')) {
            cls += ' diff-hunk';
          } else if (
            line.startsWith('index ') ||
            line.startsWith('--- ') ||
            line.startsWith('+++ ') ||
            line.startsWith('new file') ||
            line.startsWith('deleted file')
          ) {
            cls += ' diff-meta';
          }
          return `<span class="${cls}">${escapeHtml(line)}</span>`;
        })
        .join('');
      const openAttr = idx < 3 ? ' open' : '';
      return `
        <details class="worktree-diff-file"${openAttr}>
          <summary class="worktree-diff-file-header">
            <span>${escapeHtml(fileName)}</span>
            <span class="worktree-diff-stats">
              <span class="stat-add">+${adds}</span>
              <span class="stat-del">-${dels}</span>
            </span>
          </summary>
          <pre class="worktree-diff-code">${bodyHtml}</pre>
        </details>
      `;
    })
    .join('');
}

function buildWorktreeCard(wt: any): HTMLElement {
  const wtCard = document.createElement('div');
  wtCard.className = 'worktree-card';
  const fileCount = Array.isArray(wt.files) ? wt.files.length : 0;

  wtCard.innerHTML = `
    <div class="worktree-card-header">
      <div>
        <strong>Isolated Worktree:</strong> <code>${escapeHtml(wt.branch || '')}</code>
        (${fileCount} file${fileCount === 1 ? '' : 's'} changed)
      </div>
      <div class="worktree-card-actions">
        <button type="button" class="btn-xs" data-wt-act="toggle-diff">Review Diff</button>
        <button type="button" class="btn-xs" data-wt-act="discard">Discard</button>
        <button type="button" class="btn-xs primary" data-wt-act="merge">Merge &amp; Apply</button>
      </div>
    </div>
    <div class="worktree-diff-panel" hidden></div>
  `;

  const diffPanel = wtCard.querySelector('.worktree-diff-panel') as HTMLElement | null;
  const toggleDiffBtn = wtCard.querySelector('[data-wt-act="toggle-diff"]') as HTMLButtonElement | null;
  let diffRendered = false;

  toggleDiffBtn?.addEventListener('click', async () => {
    if (!diffPanel) return;
    const willShow = diffPanel.hasAttribute('hidden');
    if (willShow) {
      if (!diffRendered) {
        let diffText = wt.diff;
        let wtFiles = wt.files;
        if (diffText === undefined && wt.worktreePath) {
          try {
            const res = await fetch(`/api/git/worktree/diff?worktreePath=${encodeURIComponent(wt.worktreePath)}`);
            if (res.ok) {
              const data = await res.json();
              diffText = data.diff;
              wtFiles = data.files || wtFiles;
            }
          } catch (_) {
            // Fall back to file list
          }
        }
        diffPanel.innerHTML = renderDiffPanelHtml(diffText || '', wtFiles || []);
        diffRendered = true;
      }
      diffPanel.removeAttribute('hidden');
      if (toggleDiffBtn) toggleDiffBtn.textContent = 'Hide Diff';
    } else {
      diffPanel.setAttribute('hidden', '');
      if (toggleDiffBtn) toggleDiffBtn.textContent = 'Review Diff';
    }
  });

  wtCard.querySelector('[data-wt-act="merge"]')?.addEventListener('click', async () => {
    const res = await fetch('/api/git/worktree/merge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreePath: wt.worktreePath, branch: wt.branch })
    });
    if (res.ok) {
      wtCard.innerHTML = `<span>Merged <code>${escapeHtml(wt.branch || '')}</code> into workspace and cleaned up worktree.</span>`;
    } else {
      const err = await res.json().catch(() => ({}));
      wtCard.insertAdjacentHTML('beforeend', `<div style="color:var(--status-danger);">Merge failed: ${escapeHtml(err.error || res.statusText)}</div>`);
    }
  });

  wtCard.querySelector('[data-wt-act="discard"]')?.addEventListener('click', async () => {
    const res = await fetch('/api/git/worktree/discard', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreePath: wt.worktreePath, branch: wt.branch })
    });
    if (res.ok) {
      wtCard.innerHTML = `<span>Discarded isolated worktree <code>${escapeHtml(wt.branch || '')}</code>.</span>`;
    }
  });

  return wtCard;
}

export function initChatSender(opts: ChatSenderOptions) {
  const {
    promptInput,
    messagesContainer,
    inputModelTag,
    metaProvider,
    tempSlider,
    activeStreams,
    getCurrentSessionId,
    getAttachedFiles,
    clearAttachedFiles,
    getCurrentEffort,
    getCurrentWorktree,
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
  } = opts;

  async function sendMessage() {
    stopVoiceIfRecording();

    const text = promptInput.value.trim();
    const activeSessionId = getCurrentSessionId();
    const attachedFiles = getAttachedFiles();
    if ((!text && attachedFiles.length === 0) || activeStreams.has(activeSessionId)) return;

    if (text === '/clear') {
      promptInput.value = '';
      promptInput.style.height = 'auto';
      updateSendBtnState();
      await clearChatPage();
      return;
    }
    if (text === '/new') {
      promptInput.value = '';
      promptInput.style.height = 'auto';
      updateSendBtnState();
      await resetSession();
      return;
    }
    if (text === '/models') {
      promptInput.value = '';
      promptInput.style.height = 'auto';
      updateSendBtnState();
      switchTab('models');
      return;
    }
    if (text === '/skills') {
      promptInput.value = '';
      promptInput.style.height = 'auto';
      updateSendBtnState();
      switchTab('skills');
      return;
    }

    const currentAttachments = [...attachedFiles];
    promptInput.value = '';
    promptInput.style.height = 'auto';
    clearAttachedFiles();
    renderAttachedChips();
    updateSendBtnState();

    const streamAbortController = new AbortController();

    const displayPrompt = text || (currentAttachments.length ? 'Attached file(s)' : '');
    appendUserMessage(displayPrompt, currentAttachments);
    const userRowEl = messagesContainer.lastElementChild as HTMLElement | null;

    const selectedModelName = (inputModelTag?.textContent || '').trim();
    const selectedProvider = (metaProvider?.textContent || '').trim().toLowerCase();
    const { row, bubble } = createAgentMessageContainer(selectedModelName || undefined);
    messagesContainer.appendChild(row);
    scrollToBottom();

    const streamEntry: ActiveSessionStream = {
      sessionId: activeSessionId,
      userRow: userRowEl,
      agentRow: row,
      prompt: displayPrompt,
      abortController: streamAbortController
    };
    activeStreams.set(activeSessionId, streamEntry);
    syncCurrentSessionRunUI();
    void loadSessions();

    const runningBadge = document.createElement('div');
    runningBadge.className = 'running-badge';
    runningBadge.appendChild(createThinkingSphere(24));
    const statusTextEl = document.createElement('span');
    statusTextEl.className = 'running-status-text';
    statusTextEl.textContent = 'Thinking...';
    runningBadge.appendChild(statusTextEl);
    bubble.appendChild(runningBadge);

    const streamState: { thoughts: any[]; tools: any[]; fallbacks: any[] } = {
      thoughts: [],
      tools: [],
      fallbacks: []
    };

    let fullPrompt = text;
    const multimodalAttachments: Array<{ name: string; mimeType: string; data: string }> = [];
    if (currentAttachments.length > 0) {
      const textParts: string[] = [];
      currentAttachments.forEach((att) => {
        if (att.isImage && att.data) {
          multimodalAttachments.push({
            name: att.name,
            mimeType: att.type || 'image/png',
            data: att.data
          });
          textParts.push(`- [Image attached: ${att.name} (${formatBytes(att.size)})]`);
        } else if (att.content) {
          textParts.push(`--- [FILE: ${att.name}] ---\n${att.content}\n--- [END OF ${att.name}] ---`);
        } else {
          textParts.push(`- ${att.name} (${formatBytes(att.size)})`);
        }
      });
      if (textParts.length > 0) {
        const attText = `Attached file(s) and context:\n${textParts.join('\n')}`;
        fullPrompt = (attText + '\n\n' + (text || 'Please inspect the attached files.')).trim();
      }
    }

    try {
      const sliderTemp = tempSlider ? parseFloat(tempSlider.value) : NaN;
      const response = await fetch('/api/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: fullPrompt,
          ...(activeSessionId ? { sessionId: activeSessionId } : {}),
          ...(selectedProvider ? { provider: selectedProvider } : {}),
          ...(selectedModelName ? { model: selectedModelName } : {}),
          ...(multimodalAttachments.length > 0 ? { attachments: multimodalAttachments } : {}),
          ...(Number.isFinite(sliderTemp) ? { temperature: sliderTemp } : {}),
          effort: getCurrentEffort(),
          worktree: getCurrentWorktree()
        }),
        signal: streamAbortController.signal
      });

      if (!response.ok || !response.body) {
        throw new Error(`Server returned HTTP ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      const processSSEBlock = (block: string) => {
        if (!block.trim()) return;
        const matchEvent = block.match(/^event:\s*(\w+)/m);
        const dataLines = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => (l.startsWith('data: ') ? l.slice(6) : l.slice(5)));

        if (matchEvent && dataLines.length > 0) {
          const eventName = matchEvent[1];
          const rawData = dataLines.join('\n');
          let payload: any;
          try {
            payload = JSON.parse(rawData);
          } catch (_) {
            payload = rawData;
          }
          if (eventName === 'approval_required') {
            showApprovalPrompt(payload);
            return;
          }
          if (eventName === 'approval_resolved') {
            if (payload?.id) dismissApprovalPrompt(payload.id);
            return;
          }
          handleAgentEvent(eventName, payload, bubble, runningBadge, streamState);
          if (eventName === 'done' && payload?.contextUsage && getCurrentSessionId() === activeSessionId) {
            setServerContextUsage(payload.contextUsage);
          }
          if (eventName === 'done' && payload?.worktree?.hasChanges) {
            bubble.appendChild(buildWorktreeCard(payload.worktree));
          }
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() ?? '';
        for (const block of blocks) {
          processSSEBlock(block);
        }
      }

      buffer += decoder.decode();
      if (buffer.trim()) {
        processSSEBlock(buffer);
      }
    } catch (err: any) {
      if (runningBadge && runningBadge.parentNode) runningBadge.remove();
      const errBox = document.createElement('div');
      if (err?.name === 'AbortError') {
        errBox.style.color = 'var(--text-muted)';
        errBox.style.fontSize = '0.84rem';
        errBox.textContent = 'Generation stopped by user.';
      } else {
        errBox.style.color = 'var(--accent-red)';
        errBox.innerHTML = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px;"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg><strong>Error:</strong> ${escapeHtml(err?.message || err)}`;
      }
      bubble.appendChild(errBox);
    } finally {
      if (runningBadge && runningBadge.parentNode) runningBadge.remove();
      if (activeStreams.get(activeSessionId) === streamEntry) {
        activeStreams.delete(activeSessionId);
      }
      syncCurrentSessionRunUI();
      if (getCurrentSessionId() === activeSessionId) {
        promptInput.focus();
      }
      loadSessions();
    }
  }

  return { sendMessage };
}
