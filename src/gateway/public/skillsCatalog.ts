import { byId, escapeHtml } from './utils.js';
import { renderSkillCardHtml, renderErrorMessage } from './components.js';

export interface SkillsCatalogDeps {
  skillsList: HTMLElement | null;
  ACTION_ITEMS: Array<{ label: string; desc: string }>;
  MENTION_ITEMS: Array<{ label: string; desc: string }>;
  getPluginsState: () => { connected: Array<Record<string, any>>; catalog: Array<Record<string, any>> };
  openPluginConnectModal: (entry: any) => void;
  togglePlugin: (id: string, enabled: boolean) => Promise<void>;
  disconnectPlugin: (id: string) => Promise<void>;
  quickConnectBuiltin: (entry: any) => Promise<void>;
  loadPlugins: () => Promise<void>;
  openRefViewer: (skill: string, ref: string) => void;
}

export function initSkillsCatalog(deps: SkillsCatalogDeps) {
  const {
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
  } = deps;

  let cachedSkills: Array<Record<string, any>> = [];
  let activeSkillsSubTab: 'user' | 'mcp' | 'builtin' = 'user';
  let skillsSearchQuery = '';

  const skillsCountUserEl = byId('skillsCountUser');
  const skillsCountMcpEl = byId('skillsCountMcp');
  const skillsCountBuiltinEl = byId('skillsCountBuiltin');
  const skillsSearchInput = byId('skillsSearchInput') as HTMLInputElement | null;
  const openConnectMcpFromSkillsBtn = byId('openConnectMcpFromSkillsBtn');

  function classifySkillCategory(skill: Record<string, any>): 'user' | 'mcp' | 'builtin' {
    if (skill.type === 'mcp' || skill.source === 'mcp') return 'mcp';
    if (skill.type === 'workflow' || (skill.source && skill.source !== 'builtin')) return 'user';
    return 'builtin';
  }

  function createSkillCardElement(skill: Record<string, any>): HTMLElement {
    const card = document.createElement('details');
    card.className = 'skill-card skill-collapsible';
    card.innerHTML = renderSkillCardHtml(skill as any);
    card.querySelectorAll<HTMLElement>('.ref-pill-btn').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openRefViewer(btn.dataset.skill || '', btn.dataset.ref || '');
      });
    });
    return card;
  }

  function appendSkillsSection(container: HTMLElement, title: string, meta: string, items: Array<Record<string, any>>) {
    const heading = document.createElement('div');
    heading.className = 'skills-section-heading';
    heading.innerHTML = `<h4>${escapeHtml(title)}</h4><span class="skills-section-meta">${escapeHtml(meta)}</span>`;
    container.appendChild(heading);

    const grid = document.createElement('div');
    grid.className = 'skills-grid';
    for (const skill of items) {
      grid.appendChild(createSkillCardElement(skill));
    }
    container.appendChild(grid);
  }

  function renderSkillsView() {
    if (!skillsList) return;
    const q = skillsSearchQuery.trim().toLowerCase();
    const matchesSearch = (name: string, desc = '') =>
      !q || name.toLowerCase().includes(q) || desc.toLowerCase().includes(q);

    const sortNewestFirst = <T extends Record<string, any>>(items: T[]): T[] =>
      [...items].sort((a, b) => {
        const aTime = typeof a.addedAt === 'number' ? a.addedAt : (a.connectedAt ? Date.parse(String(a.connectedAt)) || 0 : 0);
        const bTime = typeof b.addedAt === 'number' ? b.addedAt : (b.connectedAt ? Date.parse(String(b.connectedAt)) || 0 : 0);
        if (bTime !== aTime) return bTime - aTime;
        const aIdx = typeof a.orderIndex === 'number' ? a.orderIndex : 0;
        const bIdx = typeof b.orderIndex === 'number' ? b.orderIndex : 0;
        return bIdx - aIdx;
      });

    const userSkills = sortNewestFirst(cachedSkills.filter((s) => classifySkillCategory(s) === 'user'));
    const mcpSkills = sortNewestFirst(cachedSkills.filter((s) => classifySkillCategory(s) === 'mcp'));
    const builtinSkills = sortNewestFirst(cachedSkills.filter((s) => classifySkillCategory(s) === 'builtin'));
    const { connected: rawConnectedPlugins, catalog: catalogPlugins } = getPluginsState();
    const connectedPlugins = sortNewestFirst<Record<string, any>>(
      rawConnectedPlugins.map((p, idx) => ({ ...p, orderIndex: idx }))
    );

    if (skillsCountUserEl) skillsCountUserEl.textContent = String(userSkills.length);
    if (skillsCountMcpEl) skillsCountMcpEl.textContent = String(connectedPlugins.length + mcpSkills.length);
    if (skillsCountBuiltinEl) skillsCountBuiltinEl.textContent = String(builtinSkills.length);

    skillsList.innerHTML = '';

    if (activeSkillsSubTab === 'user') {
      const filtered = userSkills.filter((s) => matchesSearch(s.name || '', s.description || ''));
      if (filtered.length === 0) {
        skillsList.innerHTML = `
          <div class="skills-empty-box">
            <div>${q ? `No user skills matching "${escapeHtml(skillsSearchQuery)}".` : 'No custom JS or SKILL.md skills found in your skills directory yet.'}</div>
            ${!q ? `<button class="btn-sm primary-sm" type="button" data-empty-create-skill="1">Create Your First Skill</button>` : ''}
          </div>
        `;
        skillsList.querySelector('[data-empty-create-skill]')?.addEventListener('click', () => {
          byId('openCreateSkillModalBtn')?.click();
        });
        return;
      }

      const jsSkills = filtered.filter((s) => s.type !== 'workflow');
      const mdWorkflows = filtered.filter((s) => s.type === 'workflow');
      if (mdWorkflows.length > 0) {
        appendSkillsSection(skillsList, 'SKILL.md Workflows', `${mdWorkflows.length} workflow${mdWorkflows.length === 1 ? '' : 's'}`, mdWorkflows);
      }
      if (jsSkills.length > 0) {
        appendSkillsSection(skillsList, 'Custom JS Skills', `${jsSkills.length} tool${jsSkills.length === 1 ? '' : 's'}`, jsSkills);
      }
      return;
    }

    if (activeSkillsSubTab === 'mcp') {
      const filteredConnected = connectedPlugins.filter((p) => matchesSearch(p.name, p.description));
      const connHeading = document.createElement('div');
      connHeading.className = 'skills-section-heading';
      connHeading.innerHTML = `<h4>Connected MCP Servers &amp; Plugins</h4><span class="skills-section-meta">${filteredConnected.length} connected</span>`;
      skillsList.appendChild(connHeading);

      if (filteredConnected.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'skills-empty-box';
        empty.innerHTML = `
          <div>${q ? `No connected MCP servers matching "${escapeHtml(skillsSearchQuery)}".` : 'No MCP servers or plugins connected yet.'}</div>
          <button class="btn-sm primary-sm" type="button" id="emptyConnectMcpBtn">Connect Custom MCP Server</button>
        `;
        skillsList.appendChild(empty);
        empty.querySelector('#emptyConnectMcpBtn')?.addEventListener('click', () => openPluginConnectModal(null));
      } else {
        const serverGrid = document.createElement('div');
        serverGrid.className = 'skills-grid';
        for (const plugin of filteredConnected) {
          const card = document.createElement('div');
          card.className = `mcp-server-card ${plugin.status === 'connected' ? 'connected' : ''}`;
          const statusLabel = plugin.status === 'connected'
            ? `Connected · ${plugin.toolCount} tool${plugin.toolCount === 1 ? '' : 's'}`
            : plugin.status === 'disabled'
              ? 'Disabled'
              : 'Offline';
          card.innerHTML = `
            <div class="mcp-server-card-top">
              <span class="mcp-server-title">
                <span class="mcp-status-dot ${escapeHtml(plugin.status)}"></span>
                <span>${escapeHtml(plugin.name)}</span>
              </span>
              <span class="skill-tag mcp-tag">${escapeHtml(plugin.transport || plugin.kind)}</span>
            </div>
            <div class="skill-desc">${escapeHtml(plugin.description || '')}</div>
            ${plugin.lastError ? `<div class="skill-desc" style="color:var(--accent-red);">${escapeHtml(plugin.lastError)}</div>` : ''}
            <div class="mcp-server-actions">
              <span class="skills-section-meta">${escapeHtml(statusLabel)}</span>
              <div class="skills-header-actions">
                <button class="btn-xs ghost-xs" type="button" data-mcp-toggle="${escapeHtml(plugin.id)}">${plugin.enabled ? 'Disable' : 'Enable'}</button>
                <button class="btn-xs danger-xs" type="button" data-mcp-disconnect="${escapeHtml(plugin.id)}">Disconnect</button>
              </div>
            </div>
          `;
          card.querySelector('[data-mcp-toggle]')?.addEventListener('click', () => {
            void togglePlugin(plugin.id, !plugin.enabled);
          });
          card.querySelector('[data-mcp-disconnect]')?.addEventListener('click', () => {
            void disconnectPlugin(plugin.id);
          });
          serverGrid.appendChild(card);
        }
        skillsList.appendChild(serverGrid);
      }

      const filteredMcpTools = mcpSkills.filter((s) => matchesSearch(s.name || '', s.description || ''));
      if (filteredMcpTools.length > 0) {
        appendSkillsSection(skillsList, 'Registered MCP & Plugin Tools', `${filteredMcpTools.length} tool${filteredMcpTools.length === 1 ? '' : 's'}`, filteredMcpTools);
      }

      const connectedIds = new Set(connectedPlugins.map((p) => p.id));
      const availableCatalog = catalogPlugins.filter((c) => !connectedIds.has(c.id) && matchesSearch(c.name, c.description));
      if (availableCatalog.length > 0) {
        const catHeading = document.createElement('div');
        catHeading.className = 'skills-section-heading';
        catHeading.innerHTML = `<h4>Available MCP &amp; Plugin Integrations</h4><span class="skills-section-meta">${availableCatalog.length} available</span>`;
        skillsList.appendChild(catHeading);

        const catGrid = document.createElement('div');
        catGrid.className = 'skills-grid';
        for (const entry of availableCatalog) {
          const card = document.createElement('div');
          card.className = 'mcp-server-card';
          card.innerHTML = `
            <div class="mcp-server-card-top">
              <span class="mcp-server-title">${escapeHtml(entry.name)}</span>
              <span class="skill-tag mcp-tag">${escapeHtml(entry.category || entry.kind)}</span>
            </div>
            <div class="skill-desc">${escapeHtml(entry.description || '')}</div>
            <div class="mcp-server-actions">
              <span class="skills-section-meta">${escapeHtml(entry.defaultTransport || entry.kind)}</span>
              <button class="btn-xs primary-xs" type="button" data-mcp-connect="${escapeHtml(entry.id)}">Connect</button>
            </div>
          `;
          card.querySelector('[data-mcp-connect]')?.addEventListener('click', () => {
            if (entry.kind === 'builtin' && (!entry.fields || entry.fields.length === 0)) {
              void quickConnectBuiltin(entry);
            } else {
              openPluginConnectModal(entry);
            }
          });
          catGrid.appendChild(card);
        }
        skillsList.appendChild(catGrid);
      }
      return;
    }

    const filteredBuiltin = builtinSkills.filter((s) => matchesSearch(s.name || '', s.description || ''));
    if (filteredBuiltin.length === 0) {
      skillsList.innerHTML = `<div class="skills-empty-box">No built-in tools matching "${escapeHtml(skillsSearchQuery)}".</div>`;
      return;
    }
    appendSkillsSection(skillsList, 'Built-in Agent Tools', `${filteredBuiltin.length} tool${filteredBuiltin.length === 1 ? '' : 's'}`, filteredBuiltin);
  }

  document.querySelectorAll<HTMLButtonElement>('[data-skills-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.skillsTab as 'user' | 'mcp' | 'builtin';
      if (!next) return;
      activeSkillsSubTab = next;
      document.querySelectorAll<HTMLButtonElement>('[data-skills-tab]').forEach((b) => {
        const isActive = b.dataset.skillsTab === next;
        b.classList.toggle('active', isActive);
        b.setAttribute('aria-selected', String(isActive));
      });
      renderSkillsView();
    });
  });

  if (skillsSearchInput) {
    skillsSearchInput.addEventListener('input', () => {
      skillsSearchQuery = skillsSearchInput.value || '';
      renderSkillsView();
    });
  }

  if (openConnectMcpFromSkillsBtn) {
    openConnectMcpFromSkillsBtn.addEventListener('click', () => {
      openPluginConnectModal(null);
    });
  }

  async function fetchSkillsOnly() {
    if (!skillsList) return;
    try {
      const res = await fetch('/api/skills');
      const data = await res.json();
      cachedSkills = Array.isArray(data.skills) ? data.skills : [];

      for (const skill of cachedSkills) {
        if (skill.type === 'workflow') {
          const actionLabel = `/${skill.name}`;
          if (!ACTION_ITEMS.some((item) => item.label === actionLabel)) {
            ACTION_ITEMS.push({
              label: actionLabel,
              desc: skill.description ? (skill.description.length > 75 ? skill.description.slice(0, 72) + '...' : skill.description) : `Execute ${skill.name} workflow`
            });
          }
        }
      }

      renderSkillsView();
    } catch (e: unknown) {
      skillsList.innerHTML = renderErrorMessage('Failed to load skills', e);
    }
  }

  async function syncMcpResourcesAndPrompts() {
    try {
      const [resR, resP] = await Promise.all([fetch('/api/mcp/resources'), fetch('/api/mcp/prompts')]);
      if (resP.ok) {
        const pData = await resP.json();
        for (const p of pData.prompts || []) {
          const actionLabel = `/${p.server}:${p.name}`;
          if (!ACTION_ITEMS.some((item) => item.label === actionLabel)) {
            ACTION_ITEMS.push({
              label: actionLabel,
              desc: p.description || `Run MCP prompt ${p.name} from ${p.server}`
            });
          }
        }
      }
      if (resR.ok) {
        const rData = await resR.json();
        for (const r of rData.resources || []) {
          const mentionLabel = `@mcp:${r.server}/${r.name}`;
          if (!MENTION_ITEMS.some((item) => item.label === mentionLabel)) {
            MENTION_ITEMS.push({
              label: mentionLabel,
              desc: r.description || r.uri
            });
          }
        }
      }
    } catch {
      // MCP endpoints optional when offline
    }
  }

  // Session Replay & Model Arena UI wiring
  const arenaSessionSelect = byId<HTMLSelectElement>('arenaSessionSelect');
  const arenaExportTapeBtn = byId('arenaExportTapeBtn');
  const arenaReplayBtn = byId('arenaReplayBtn');
  const arenaSaveEvalBtn = byId('arenaSaveEvalBtn');
  const arenaPromptInput = byId<HTMLInputElement>('arenaPromptInput');
  const arenaTargetA = byId<HTMLInputElement>('arenaTargetA');
  const arenaTargetB = byId<HTMLInputElement>('arenaTargetB');
  const arenaCompareBtn = byId<HTMLButtonElement>('arenaCompareBtn');
  const arenaResultsBox = byId('arenaResultsBox');

  async function loadArenaSessions() {
    if (!arenaSessionSelect) return;
    try {
      const res = await fetch('/api/sessions');
      const data = await res.json();
      const prev = arenaSessionSelect.value;
      arenaSessionSelect.innerHTML = `<option value="">Select a session...</option>`;
      for (const s of data.sessions || []) {
        const opt = document.createElement('option');
        opt.value = s.sessionId;
        opt.textContent = `${s.sessionId} — ${String(s.firstTask || '').slice(0, 48)}`;
        arenaSessionSelect.appendChild(opt);
      }
      if (prev) arenaSessionSelect.value = prev;
      else if (data.currentSessionId) arenaSessionSelect.value = data.currentSessionId;
    } catch {
      // ignore
    }
  }

  arenaExportTapeBtn?.addEventListener('click', () => {
    const sid = arenaSessionSelect?.value;
    if (!sid) return;
    window.open(`/api/sessions/${encodeURIComponent(sid)}/tape`, '_blank');
  });

  arenaReplayBtn?.addEventListener('click', async () => {
    const sid = arenaSessionSelect?.value;
    if (!sid || !arenaResultsBox) return;
    arenaResultsBox.innerHTML = `<div class="activity-empty">Replaying ${escapeHtml(sid)} deterministically offline...</div>`;
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/replay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mockTools: true })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Replay failed');
      arenaResultsBox.innerHTML = `
        <div class="arena-result-card">
          <div><strong>Offline Replay (${escapeHtml(sid)})</strong> — ${data.replayedTurns || data.steps?.length || 0} steps</div>
          <div class="skill-desc">${escapeHtml(String(data.content || data.answer || JSON.stringify(data)).slice(0, 800))}</div>
        </div>
      `;
    } catch (err) {
      arenaResultsBox.innerHTML = renderErrorMessage('Replay failed', err);
    }
  });

  arenaSaveEvalBtn?.addEventListener('click', async () => {
    const sid = arenaSessionSelect?.value;
    if (!sid || !arenaResultsBox) return;
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/save-eval`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Save failed');
      arenaResultsBox.innerHTML = `<div class="arena-result-card"><strong>Saved Regression Test:</strong> <code>${escapeHtml(data.caseId)}</code> (${data.totalCases} total cases in <code>${escapeHtml(data.suitePath)}</code>)</div>`;
    } catch (err) {
      arenaResultsBox.innerHTML = renderErrorMessage('Save regression test failed', err);
    }
  });

  arenaCompareBtn?.addEventListener('click', async () => {
    const promptVal = (arenaPromptInput?.value || '').trim();
    if (!promptVal || !arenaResultsBox) return;
    const parseTarget = (raw: string) => {
      const [provider, ...rest] = raw.trim().split('/');
      return { provider: provider || 'local', model: rest.join('/') || 'auto' };
    };
    const targets = [parseTarget(arenaTargetA?.value || 'local/auto'), parseTarget(arenaTargetB?.value || 'gemini/gemini-3.5-flash')];
    arenaCompareBtn.disabled = true;
    arenaResultsBox.innerHTML = `<div class="activity-empty">Running side-by-side model comparison...</div>`;
    try {
      const res = await fetch('/api/compare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: promptVal, targets })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Comparison failed');
      const cards = (data.results || []).map((r: any) => `
        <div class="arena-result-card">
          <div class="mcp-server-card-top">
            <strong>${escapeHtml(`${r.provider}/${r.model}`)}</strong>
            <span class="skills-section-meta">${escapeHtml(`${r.durationMs || 0}ms · ${r.usage?.totalTokens || 0} tok`)}</span>
          </div>
          <div class="skill-desc">${escapeHtml(String(r.content || r.answer || r.error || '').slice(0, 700))}</div>
        </div>
      `).join('');
      arenaResultsBox.innerHTML = `<div class="arena-results-grid">${cards}</div>`;
    } catch (err) {
      arenaResultsBox.innerHTML = renderErrorMessage('Model comparison failed', err);
    } finally {
      arenaCompareBtn.disabled = false;
    }
  });

  async function loadSkills() {
    if (!skillsList) return;
    await Promise.all([fetchSkillsOnly(), loadPlugins(), syncMcpResourcesAndPrompts()]);
  }

  return {
    renderSkillsView,
    fetchSkillsOnly,
    syncMcpResourcesAndPrompts,
    loadArenaSessions,
    loadSkills
  };
}
