#!/usr/bin/env node
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

// Silence Node.js 22-24's noisy built-in `node:sqlite` ExperimentalWarning so the CLI prompt stays clean
const _origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === 'string' ? warning : warning?.message || '';
  const type = typeof args[0] === 'string' ? args[0] : (args[0]?.type || warning?.name || '');
  if (type === 'ExperimentalWarning' && /SQLite/i.test(msg)) return;
  return _origEmitWarning(warning, ...args);
};

// Fast-path --version / -v before loading any heavy runtime modules (<50ms cold start)
if (process.argv.slice(2).some((a) => a === '--version' || a === '-v')) {
  const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
  let ver = '1.2.1';
  try { ver = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || ver; } catch { /* ignore */ }
  console.log(ver);
  process.exit(0);
}

const loadAgentModule = () => import('../dist/agent.js');
const loadModelService = () => import('../dist/modelService.js');
const loadHuggingFace = () => import('../dist/huggingface.js');
const loadDeviceSpecs = () => import('../dist/deviceSpecs.js');
const loadModelAdvisor = () => import('../dist/modelAdvisor.js');
const loadGateway = () => import('../dist/gateway/server.js');
const loadCliInit = () => import('../dist/cli/init.js');
const loadDistiller = () => import('../dist/memory/distiller.js');
const loadSelfHealer = () => import('../dist/selfHeal.js');
const loadService = () => import('../dist/service.js');
const loadTui = () => import('../dist/cli/tui.js');
const loadKeyVault = () => import('../dist/utils/keyVault.js');
const loadOnboarding = () => import('../dist/cli/onboarding.js');
const loadDoctor = () => import('../dist/cli/doctor.js');
const loadEvalRunner = () => import('../dist/eval/runner.js');

const __cliFilename = fileURLToPath(import.meta.url);
const __cliDirname = path.dirname(__cliFilename);
let PKG_VERSION = '1.2.1';
try {
  const pkgRaw = fs.readFileSync(path.resolve(__cliDirname, '..', 'package.json'), 'utf8');
  PKG_VERSION = JSON.parse(pkgRaw).version || PKG_VERSION;
} catch {
  // Fallback to default version
}

// ANSI terminal colors
const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  skyBlue: '\x1b[38;2;56;189;248m',
  cyan: '\x1b[38;2;37;99;235m',
  goldLight: '\x1b[38;2;56;189;248m',
  goldMid: '\x1b[38;2;37;99;235m',
  goldDark: '\x1b[38;2;30;58;138m',
  border: '\x1b[38;2;42;82;148m',
  muted: '\x1b[38;2;124;142;166m',
  white: '\x1b[38;2;232;238;247m',
  magenta: '\x1b[35m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  red: '\x1b[31m',
  gray: '\x1b[90m'
};

// Track output lines emitted after the banner so we can update the banner in-place
let linesSinceBanner = null;
const origConsoleLog = console.log.bind(console);
const origConsoleError = console.error.bind(console);

function countRenderedLines(args) {
  const str = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  const cols = output.columns || 80;
  const rawLines = str.split('\n');
  let total = 0;
  for (const line of rawLines) {
    const visible = line.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
    total += Math.max(1, Math.ceil((visible.length || 1) / cols));
  }
  return total;
}

console.log = (...args) => {
  if (linesSinceBanner !== null) {
    linesSinceBanner += countRenderedLines(args);
  }
  origConsoleLog(...args);
};

console.error = (...args) => {
  if (linesSinceBanner !== null) {
    linesSinceBanner += countRenderedLines(args);
  }
  origConsoleError(...args);
};

// Track whether the banner is pinned at the top of the current screen
let bannerAtTop = false;
let lastBannerState = null;

function stripAnsi(str) {
  return String(str).replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

function truncatePlain(str, maxLen) {
  const s = String(str || '');
  if (maxLen <= 0) return '';
  if (s.length <= maxLen) return s;
  if (maxLen <= 3) return s.slice(0, maxLen);
  return s.slice(0, maxLen - 3) + '...';
}

function truncatePathLeft(str, maxLen) {
  const s = String(str || '');
  if (maxLen <= 0) return '';
  if (s.length <= maxLen) return s;
  if (maxLen <= 3) return s.slice(-maxLen);
  return '...' + s.slice(-(maxLen - 3));
}

function padVisible(str, width, align = 'left') {
  const visLen = stripAnsi(str).length;
  if (visLen >= width) return str;
  const diff = width - visLen;
  if (align === 'center') {
    const left = Math.floor(diff / 2);
    const right = diff - left;
    return ' '.repeat(left) + str + ' '.repeat(right);
  }
  if (align === 'right') {
    return ' '.repeat(diff) + str;
  }
  return str + ' '.repeat(diff);
}

/**
 * Render OMega's om.svg (16x16 viewBox) as a 20x10 binary ("0" and "1") graphic
 * with the exact #f5b547 -> #de9422 -> #b56e0c vertical gradient.
 */
function buildSvgLogoLines() {
  const mask = [
    ' ################## ',
    '####################',
    '#####          #####',
    '####################',
    '####################',
    '               #####',
    '####################',
    '               #####',
    '####################',
    ' ################## '
  ];
  // Deterministic binary stream for crisp, organic 0/1 texture
  const bits = [
    ' 011010011010110101 ',
    '10110100110100101101',
    '01011          10110',
    '11001011010110010110',
    '01101100101101001101',
    '               01101',
    '10011010110010110010',
    '               10011',
    '01100101101011010110',
    ' 101011001101001010 '
  ];
  const gradient = [
    '\x1b[38;2;56;189;248m', // #38bdf8 (0%)
    '\x1b[38;2;51;168;245m',
    '\x1b[38;2;46;146;242m',
    '\x1b[38;2;41;122;239m',
    '\x1b[38;2;37;99;235m',  // #2563eb (50%)
    '\x1b[38;2;35;90;216m',
    '\x1b[38;2;34;82;197m',
    '\x1b[38;2;32;74;177m',
    '\x1b[38;2;31;66;158m',
    '\x1b[38;2;30;58;138m'   // #1e3a8a (100%)
  ];
  return mask.map((row, r) => {
    let out = '';
    for (let c = 0; c < row.length; c++) {
      out += row[c] === '#' ? bits[r][c] : ' ';
    }
    return `${C.bold}${gradient[r]}${out}${C.reset}`;
  });
}

function categorizeToolName(name) {
  if (/^(read|write|patch|list|search|move|delete)_file$|^list_dir$|^search_files$/.test(name)) return 'file';
  if (/^(exec_command|terminal_)/.test(name)) return 'shell';
  if (/^(file_outline|go_to_definition|find_references|get_diagnostics|get_workspace_diagnostics|repo_map)$/.test(name)) return 'code';
  if (name.startsWith('git_')) return 'git';
  if (/^(search_web|fetch_page|http_request)$/.test(name)) return 'web';
  if (name.startsWith('browser_')) return 'browser';
  if (/^(screen_capture|list_windows|desktop_|clipboard_)/.test(name)) return 'desktop';
  if (/^(save|read|search|distill)_memory$|^index_knowledge$/.test(name)) return 'memory';
  if (/^(pdf_|markdown_to_pdf)/.test(name)) return 'docs';
  return 'agent';
}

function buildBannerLines(config, skillsInput, sessionId = null) {
  const termCols = output.columns || 100;
  const titleText = ` v${PKG_VERSION} `;
  let boxWidth = Math.min(Math.max(termCols - 2, 72), 104);
  // Match boxWidth parity to titleText length so leftDashes === rightDashes (perfectly centered)
  if ((boxWidth - 2 - titleText.length) % 2 !== 0) {
    boxWidth -= 1;
  }
  const innerWidth = boxWidth - 2; // inside │ ... │

  const skillsArr = Array.isArray(skillsInput) ? skillsInput : [];
  const totalCount = Array.isArray(skillsInput) ? skillsInput.length : Number(skillsInput || 0);
  const builtinTools = skillsArr.filter((s) => s.source === 'builtin');
  const customSkills = skillsArr.filter((s) => s.source !== 'builtin');

  const toolCount = builtinTools.length || totalCount;
  const skillCount = customSkills.length;

  // Group built-in tools by category
  const toolGroups = new Map();
  for (const t of builtinTools) {
    const cat = categorizeToolName(t.name);
    if (!toolGroups.has(cat)) toolGroups.set(cat, []);
    toolGroups.get(cat).push(t.name);
  }

  // Group custom skills by source
  const skillGroups = new Map();
  for (const s of customSkills) {
    const grp = s.source === 'directory' ? 'workspace' : (s.source || 'custom');
    if (!skillGroups.has(grp)) skillGroups.set(grp, []);
    skillGroups.get(grp).push(s.name);
  }

  // Wordmark with blue-to-dark-blue vertical gradient (stripped of leading margin for exact centering)
  const wordmarkRaw = [
    ' ██████╗ ███╗   ███╗███████╗ ██████╗  █████╗ ',
    '██╔═══██╗████╗ ████║██╔════╝██╔════╝ ██╔══██╗',
    '██║   ██║██╔████╔██║█████╗  ██║  ███╗███████║',
    '██║   ██║██║╚██╔╝██║██╔══╝  ██║   ██║██╔══██║',
    '╚██████╔╝██║ ╚═╝ ██║███████╗╚██████╔╝██║  ██║',
    ' ╚═════╝ ╚═╝     ╚═╝╚══════╝ ╚═════╝ ╚═╝  ╚═╝'
  ];
  const wordmarkGrad = [
    '\x1b[38;2;56;189;248m',
    '\x1b[38;2;47;158;244m',
    '\x1b[38;2;40;128;240m',
    '\x1b[38;2;37;99;235m',
    '\x1b[38;2;33;78;187m',
    '\x1b[38;2;30;58;138m'
  ];
  const wordmarkWidth = wordmarkRaw[1].length;
  const wordmarkPad = ' '.repeat(Math.max(0, Math.round((boxWidth - wordmarkWidth) / 2)));
  const wordmarkLines = wordmarkRaw.map((l, i) => `${wordmarkPad}${C.bold}${wordmarkGrad[i]}${l}${C.reset}`);

  // Column widths inside the box: 1 pad left + leftCol + 2 gap + rightCol + 1 pad right
  const leftColWidth = Math.min(28, Math.max(20, Math.floor(innerWidth * 0.30)));
  const rightColWidth = Math.max(24, innerWidth - leftColWidth - 4);

  // Build left column: om.svg logo + provider/model + cwd + session
  const logoLines = buildSvgLogoLines();
  const modelText = truncatePlain(config.model || 'default', Math.max(8, leftColWidth - (config.provider ? config.provider.length + 3 : 0)));
  const modelProviderLine = config.provider
    ? `${C.bold}${C.goldLight}${modelText}${C.reset}${C.muted} · ${config.provider}${C.reset}`
    : `${C.bold}${C.goldLight}${truncatePlain(config.model || 'default', leftColWidth)}${C.reset}`;
  const workDirDisplay = truncatePathLeft(
    path.resolve(config.workspaceDir || process.cwd()),
    leftColWidth
  );
  const sessionDisplay = sessionId ? truncatePlain(`Session: ${sessionId}`, leftColWidth) : '';

  const leftRows = [
    '',
    ...logoLines,
    '',
    modelProviderLine,
    `${C.muted}${workDirDisplay}${C.reset}`,
    ...(sessionDisplay ? [`${C.gray}${sessionDisplay}${C.reset}`] : [])
  ];
  const modelRowIdx = 1 + logoLines.length + 1;

  // Build right column: Available Tools + Available Skills + summary footer
  const rightRows = [];
  rightRows.push(`${C.bold}${C.goldLight}Available Tools${C.reset}`);

  const toolGroupEntries = Array.from(toolGroups.entries());
  const maxToolGroupsShown = 8;
  for (const [cat, names] of toolGroupEntries.slice(0, maxToolGroupsShown)) {
    const prefix = `${cat}: `;
    const listStr = truncatePlain(names.join(', '), Math.max(8, rightColWidth - prefix.length));
    rightRows.push(`${C.muted}${prefix}${C.reset}${C.white}${listStr}${C.reset}`);
  }
  if (toolGroupEntries.length > maxToolGroupsShown) {
    const remaining = toolGroupEntries.length - maxToolGroupsShown;
    rightRows.push(`${C.gray}(and ${remaining} more toolset${remaining === 1 ? '' : 's'}...)${C.reset}`);
  } else if (toolGroupEntries.length === 0) {
    rightRows.push(`${C.gray}${toolCount} tools loaded${C.reset}`);
  }

  rightRows.push('');
  rightRows.push(`${C.bold}${C.goldLight}Available Skills${C.reset}`);
  const skillGroupEntries = Array.from(skillGroups.entries());
  if (skillGroupEntries.length > 0) {
    for (const [grp, names] of skillGroupEntries.slice(0, 4)) {
      const prefix = `${grp}: `;
      const listStr = truncatePlain(names.join(', '), Math.max(8, rightColWidth - prefix.length));
      rightRows.push(`${C.muted}${prefix}${C.reset}${C.white}${listStr}${C.reset}`);
    }
  } else {
    rightRows.push(`${C.gray}(none loaded)${C.reset}`);
  }

  rightRows.push('');
  const footerSummary = `${toolCount} tools · ${skillCount} skills`;
  const footerRowIdx = rightRows.length;
  rightRows.push(`${C.muted}${truncatePlain(footerSummary, rightColWidth)}${C.reset}`);

  // Combine left and right columns inside the rounded box
  const totalBodyRows = Math.max(leftRows.length, rightRows.length);
  const dashCount = Math.max(2, innerWidth - titleText.length);
  const leftDashes = Math.floor(dashCount / 2);
  const rightDashes = dashCount - leftDashes;

  const topBorder = `${C.border}╭${'─'.repeat(leftDashes)}${C.reset}${C.bold}${C.goldLight}${titleText}${C.reset}${C.border}${'─'.repeat(rightDashes)}╮${C.reset}`;
  const bottomBorder = `${C.border}╰${'─'.repeat(innerWidth)}╯${C.reset}`;

  const bodyLines = [];
  for (let i = 0; i < totalBodyRows; i++) {
    const leftCell = padVisible(leftRows[i] || '', leftColWidth, 'center');
    const rightCell = padVisible(rightRows[i] || '', rightColWidth, 'left');
    bodyLines.push(`${C.border}│${C.reset} ${leftCell}  ${rightCell} ${C.border}│${C.reset}`);
  }

  return {
    allLines: ['', ...wordmarkLines, topBorder, ...bodyLines, bottomBorder, ''],
    bodyLines,
    // 1-based terminal row numbers when printed at top of screen:
    // Row 1: blank, Rows 2..7: wordmark (6), Row 8: topBorder, Row 9+: bodyLines[0..]
    modelScreenRow: 9 + modelRowIdx,
    footerScreenRow: 9 + footerRowIdx,
    modelRowIdx,
    footerRowIdx,
    totalHeight: 1 + wordmarkLines.length + 1 + bodyLines.length + 1 + 1
  };
}

function printBanner(config, skillsInput, clearFirst = false, sessionId = null) {
  if (clearFirst && output.isTTY) {
    output.write('\x1b[2J\x1b[H');
    bannerAtTop = true;
    linesSinceBanner = 0;
  }
  const built = buildBannerLines(config, skillsInput, sessionId);
  lastBannerState = {
    config: { ...config },
    skillsInput,
    sessionId,
    ...built
  };
  origConsoleLog(built.allLines.join('\n'));
}

/**
 * Update the Provider/Model and Footer lines directly in the top banner in-place without corrupting layout
 */
function updateBannerInPlace(config, skillsInput, sessionId = null) {
  if (!output.isTTY || !bannerAtTop || !lastBannerState) return;
  const rows = output.rows || 30;
  // Only update in place if the terminal hasn't scrolled the top banner off-screen
  if ((linesSinceBanner || 0) + lastBannerState.totalHeight >= rows) return;

  const mergedConfig = { ...lastBannerState.config, ...config };
  const resolvedSkills = Array.isArray(skillsInput) ? skillsInput : lastBannerState.skillsInput;
  const resolvedSession = sessionId || lastBannerState.sessionId;
  const built = buildBannerLines(mergedConfig, resolvedSkills, resolvedSession);

  const modelLine = built.bodyLines[built.modelRowIdx];
  const footerLine = built.bodyLines[built.footerRowIdx];
  if (!modelLine) return;

  let seq = `\x1b[s\x1b[${built.modelScreenRow};1H\x1b[2K${modelLine}`;
  if (footerLine && built.footerScreenRow === lastBannerState.footerScreenRow) {
    seq += `\x1b[${built.footerScreenRow};1H\x1b[2K${footerLine}`;
  }
  seq += `\x1b[u`;
  output.write(seq);
  lastBannerState = { config: mergedConfig, skillsInput: resolvedSkills, sessionId: resolvedSession, ...built };
}

function printHelp() {
  const commands = [
    ['/help', 'Show this help message'],
    ['/cloud [model]', 'Switch inference to cloud models (Gemini, GPT, Claude)'],
    ['/local [model]', 'Switch inference to local models (direct zero-port, vLLM, LM Studio)'],
    ['/provider [name] [model]', 'View or switch active provider (ollama, local, openai, anthropic, gemini, openrouter, lmstudio, vllm)'],
    ['/models [provider]', 'List available models (e.g. local, all, gemini, gpt)'],
    ['/model <name>', 'Switch the active model for the current provider'],
    ['/strategy [name]', 'View or switch routing strategy (priority, latency, round_robin, fill_first, cost_optimized, context_optimized, quota_weighted, lkgp)'],
    ['/privacy [mode]', 'View or switch privacy mode (local_only, cloud_cost_saver, hybrid_opt_in)'],
    ['/style [preset]', 'View or switch output style (default, terse, less-code, action-first)'],
    ['/sticky [on|off]', 'View or toggle session stickiness (preserves prompt cache hits)'],
    ['/compression [on|off]', 'View or toggle tool-output compression & cross-turn dedup'],
    ['/setup', 'Run the interactive provider & encrypted key setup wizard'],
    ['/recommend [hf-repo]', 'Recommend best local model format (MLX/GGUF/NVFP4), quant & models for this machine'],
    ['/skills', 'List all registered skills and signatures'],
    ['/clear', 'Clear screen and conversation clean as new (keeps session)'],
    ['/cleanup', 'Clear .om_snapshots and leftover .om-worktrees (prunes orphaned branches)'],
    ['/new', 'Start a brand new conversation session'],
    ['/gateway', 'Launch the OM Web UI Gateway dashboard'],
    ['/exit', 'Exit OM']
  ];
  const padWidth = 26;
  const lines = commands.map(([cmd, desc]) => `  ${C.cyan}${cmd.padEnd(padWidth)}${C.reset}${desc}`).join('\n');
  console.log(`\n${C.bold}Available Slash Commands:${C.reset}\n${lines}\n`);
}

async function handleListModels(agent, providerName) {
  let targetProvider = (providerName || agent.config.provider || 'gemini').toLowerCase();
  const displayProvider = (targetProvider === 'openai' || targetProvider === 'chatgpt') ? 'gpt' : targetProvider;
  console.log(`\n${C.skyBlue}> Querying available models for ${C.bold}${displayProvider}${C.reset}...`);
  try {
    const isHardwareAware = targetProvider === 'local' || targetProvider === 'all';
    const hardware = isHardwareAware ? await (await loadModelService()).ModelService.getHardwareProfile() : null;
    const models = await agent.listModels(targetProvider, hardware ? { hardwareProfile: hardware } : {});
    if (hardware) {
      const hwIcon = hardware.hasGpu ? `${C.green}GPU${C.reset}` : `${C.yellow}CPU${C.reset}`;
      console.log(`\n${C.bold}Detected System Hardware [${hwIcon}${C.bold}]:${C.reset} ${hardware.summary}`);
      console.log(`${C.dim}  Recommended max local size: ~${hardware.recommendedMaxParamsB}B (${hardware.recommendedRuntime})${C.reset}`);
    }
    if (!models || models.length === 0) {
      console.log(`\n${C.yellow}! No models returned for provider '${displayProvider}'.${C.reset}\n`);
      return;
    }

    console.log(`\n${C.bold}Available Models for ${C.skyBlue}${displayProvider}${C.reset} (${models.length} models):\n`);

    const activeModel = (agent.config.model || '').toLowerCase().replace(/^models\//, '');
    for (const m of models) {
      const isCurrent = activeModel && (
        m.id.toLowerCase() === activeModel ||
        m.name.toLowerCase() === activeModel ||
        m.id.toLowerCase() === activeModel.replace(/^models\//, '')
      );
      const activeBadge = isCurrent ? ` ${C.green}${C.bold}[ACTIVE]${C.reset}` : '';
      const installedBadge = m.installed && m.provider !== 'mock' ? ` ${C.cyan}[INSTALLED]${C.reset}` : '';
      let fitBadge = '';
      if (m.hardwareFit) {
        const st = m.hardwareFit.status;
        const color = st === 'optimal' ? C.green : st === 'fits' ? C.cyan : st === 'tight' ? C.yellow : C.red;
        fitBadge = ` ${color}[${st.toUpperCase()}]${C.reset}`;
      }
      const idStr = `${C.bold}${C.skyBlue}${m.id.padEnd(34)}${C.reset}`;
      const nameStr = m.displayName && m.displayName !== m.id ? `${C.reset}${m.displayName}` : '';

      let limits = '';
      if (m.inputTokenLimit || m.outputTokenLimit) {
        const inTok = m.inputTokenLimit ? `${m.inputTokenLimit >= 1000000 ? `${(m.inputTokenLimit / 1000000).toFixed(1)}M` : `${Math.round(m.inputTokenLimit / 1000)}k`} in` : '';
        const outTok = m.outputTokenLimit ? `${m.outputTokenLimit >= 1000000 ? `${(m.outputTokenLimit / 1000000).toFixed(1)}M` : `${Math.round(m.outputTokenLimit / 1000)}k`} out` : '';
        const parts = [inTok, outTok].filter(Boolean).join(' / ');
        if (parts) limits = ` ${C.dim}(${parts})${C.reset}`;
      }

      console.log(`  * ${idStr} ${nameStr}${limits}${installedBadge}${fitBadge}${activeBadge}`);
      if (m.hardwareFit?.reason) {
        console.log(`    ${C.dim}${m.hardwareFit.reason}${C.reset}`);
      } else if (m.description) {
        const desc = m.description.length > 90 ? m.description.slice(0, 87) + '...' : m.description;
        console.log(`    ${C.dim}${desc}${C.reset}`);
      }
    }

    console.log(`\n${C.dim}Tip: Switch model using ${C.skyBlue}/model <name>${C.dim} (e.g. ${C.skyBlue}/model ${models[0]?.id}${C.dim})${C.reset}\n`);
  } catch (err) {
    console.log(`\n${C.red}x Failed to list models: ${err.message}${C.reset}\n`);
  }
}

function formatVerdictBadge(verdict, label) {
  if (verdict === 'best') return `${C.green}${C.bold}[${label.toUpperCase()}]${C.reset}`;
  if (verdict === 'fits') return `${C.cyan}[${label.toUpperCase()}]${C.reset}`;
  if (verdict === 'tight') return `${C.yellow}[${label.toUpperCase()}]${C.reset}`;
  if (verdict === 'cpu-offload') return `${C.yellow}[${label.toUpperCase()}]${C.reset}`;
  return `${C.red}[${label.toUpperCase()}]${C.reset}`;
}

function printLocalRecommendationReport(report) {
  const hw = report.hardware;
  console.log(`\n${C.bold}${C.skyBlue}OMega Local Model Advisor${C.reset}`);
  console.log(`${C.dim}────────────────────────────────────────────────────────────────────────${C.reset}`);
  console.log(`  ${C.bold}Hardware:${C.reset}          ${hw.summary}`);
  console.log(`  ${C.bold}Best Format:${C.reset}       ${C.green}${C.bold}${report.recommendedFormat.toUpperCase()}${C.reset}${report.fallbackFormats.length ? ` ${C.dim}(fallback: ${report.fallbackFormats.map((f) => f.toUpperCase()).join(', ')})${C.reset}` : ''}`);
  console.log(`  ${C.bold}Best Quant:${C.reset}        ${C.skyBlue}${report.recommendedQuant}${C.reset}`);
  console.log(`  ${C.bold}Safe Model Budget:${C.reset} ${C.bold}~${report.safeModelBudgetGb} GB${C.reset} ${C.dim}(reserving ~${report.contextHeadroomGb} GB for active conversation KV cache)${C.reset}`);
  console.log(`  ${C.bold}Max Params:${C.reset}        ~${hw.recommendedMaxParamsB}B`);
  console.log(`  ${C.bold}Best Apps:${C.reset}         ${report.recommendedApps.join(', ')}`);
  console.log(`  ${C.dim}${report.formatReason}${C.reset}\n`);

  console.log(`${C.bold}Recommended Local Models for Your Machine:${C.reset}`);
  for (const rec of report.recommendations) {
    const badgeColor = rec.fit === 'ideal' ? C.green : rec.fit === 'fits' ? C.cyan : C.yellow;
    console.log(
      `  * ${C.bold}${C.skyBlue}${rec.name}${C.reset} ${C.dim}(${rec.format.toUpperCase()} · ${rec.quant} · ~${rec.estimatedSizeGb} GB)${C.reset} ${badgeColor}[${rec.fit.toUpperCase()}]${C.reset}`
    );
    console.log(`    ${C.dim}${rec.role} — ${rec.note}${C.reset}`);
    console.log(`    ${C.dim}HF:${C.reset} ${rec.recommendedRepo}   ${C.dim}Run:${C.reset} ${C.skyBlue}${rec.runCommand}${C.reset}`);
  }

  console.log(`\n${C.bold}Tips:${C.reset}`);
  for (const tip of report.tips) {
    console.log(`  ${C.dim}- ${tip}${C.reset}`);
  }
  console.log(`\n${C.dim}Inspect any Hugging Face repo:${C.reset} ${C.skyBlue}om recommend unsloth/Qwen3-8B-GGUF${C.reset}\n`);
}

function printHfRepoRecommendation(result) {
  const hw = result.hardware;
  const trustedTag = result.isTrustedUploader ? ` ${C.green}[TRUSTED UPLOADER]${C.reset}` : '';
  console.log(`\n${C.bold}${C.skyBlue}OMega Hugging Face Repo Fit Check:${C.reset} ${C.bold}${result.repoId}${C.reset}${trustedTag}`);
  console.log(`${C.dim}────────────────────────────────────────────────────────────────────────${C.reset}`);
  console.log(`  ${C.bold}Your Machine:${C.reset}      ${hw.summary}`);
  console.log(`  ${C.bold}Preferred Format:${C.reset}  ${C.green}${hw.recommendedFormat.toUpperCase()}${C.reset} (${hw.recommendedQuant}) · Safe budget: ${C.bold}~${hw.safeModelBudgetGb} GB${C.reset}\n`);

  if (result.topPick) {
    const top = result.topPick;
    console.log(`${C.bold}Top Pick:${C.reset} ${C.skyBlue}${C.bold}${top.displayName}${C.reset} ${formatVerdictBadge(top.verdict, top.verdictLabel)}`);
    console.log(`  ${C.dim}Format: ${top.format.toUpperCase()} · Quant: ${top.quant} · Size: ${top.sizeGb} GB · Score: ${top.score}/100${C.reset}`);
    for (const r of top.reasons) console.log(`  ${C.green}+${C.reset} ${r}`);
    for (const w of top.warnings) console.log(`  ${C.yellow}!${C.reset} ${w}`);
    console.log('');
  }

  if (result.candidates.length > 0) {
    console.log(`${C.bold}Ranked Files (${Math.min(result.candidates.length, 10)} of ${result.candidates.length}):${C.reset}`);
    for (const c of result.candidates.slice(0, 10)) {
      const sizeStr = c.sizeGb > 0 ? `${c.sizeGb} GB` : 'size N/A';
      console.log(
        `  ${String(c.score).padStart(3)}/100  ${formatVerdictBadge(c.verdict, c.verdictLabel)}  ${C.bold}${c.displayName}${C.reset} ${C.dim}(${c.format.toUpperCase()} · ${c.quant} · ${sizeStr})${C.reset}`
      );
    }
    console.log('');
  }

  if (result.advisories.length > 0) {
    console.log(`${C.bold}Notes:${C.reset}`);
    for (const adv of result.advisories) {
      console.log(`  ${C.yellow}!${C.reset} ${adv}`);
    }
    console.log('');
  }
}

async function main() {
  const args = process.argv.slice(2);

  // Version flag (standard check used by external launchers like `ollama launch`)
  if (args.includes('--version') || args.includes('-v')) {
    console.log(PKG_VERSION);
    return;
  }

  // Help flag
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`
OMEGA (omega-harness) v${PKG_VERSION} — Local-First Agent Harness CLI
Usage:
  om init [dir]                         Scaffold a new OMega project, template skills, and secure .env
  om setup                              Interactive 60-second wizard to connect a model & store API keys
  om doctor [--live] [provider/model]   Check environment, keys, local runtimes, and test live connection
  om connect <provider/model>           Switch default model in 1 line (e.g. openai/gpt-4o-mini, mistral/mistral-small-latest)
  om [options]                          Start interactive agent REPL
  om [options] "<instruction>"          Run single task and exit (e.g. om -m openai/gpt-4o-mini "Summarize README")
  om gateway                            Start OMega Web UI Gateway dashboard (http://127.0.0.1:3000)
  om models [provider]                  List available models (e.g. local, ollama, openai, anthropic, mistral, all)
  om keys <list|set|delete>             Manage encrypted local API keys (~/.omega/keys.enc.json)
  om pull hf:<org>/<model>              Download a Hugging Face model into OMega's local cache
  om run hf:<org>/<model> [--cloud|--ui] Auto-pull & run a Hugging Face model locally or via HF Router
  om recommend [hf:<org>/<model>]       Recommend best local format (MLX/GGUF/NVFP4), quant & models for this PC
  om eval [--provider <p>] [--model <m>] Run automated task-accuracy eval suite (default: mock)
  om cleanup                            Clear rollback snapshots & leftover task worktrees
  om heal "<error>" [--test "<cmd>"]    Run explicit self-heal diagnosis & patch (--auto-commit optional)
  om distill                            Distill session memory into MEMORY.md
  om service <action>                   Manage cross-platform OS service (install|start|stop|restart|uninstall|status)
  om mcp <auth|status|logout> [server]  Authenticate remote MCP servers via OAuth 2.1 PKCE
  om telemetry [--days=7] [--json]      Inspect local metrics & tuning recommendations

Launcher & Provider Options:
  -m, --model <spec>                    Model or provider/model (e.g. openai/gpt-4o-mini, claude-sonnet-4-5, ollama/qwen3:8b)
  --provider <name>                     Explicit provider (openai, anthropic, gemini, mistral, deepseek, groq, xai, openrouter, ollama, local, ...)
  --base-url <url>                      Override provider API base URL (env: OM_BASE_URL)
  --api-key <key>                       Override provider API key (env: OM_API_KEY)
  --config <path>                       Load config JSON file (default: ~/.omega/config.json -> ./om.config.json)
  --context-length, --num-ctx <tokens>  Override model context window size (env: OM_CONTEXT_LENGTH / OLLAMA_NUM_CTX)
  --workspace, --cwd <dir>              Override workspace directory (env: OM_WORKSPACE_DIR)
  --strategy <name>                     Routing strategy (priority, latency, round_robin, fill_first, cost_optimized, context_optimized, quota_weighted, lkgp)
  --style, --output-style <preset>      Output conciseness style (default, terse, less-code, action-first)
  --sticky / --no-sticky                Enable or disable session stickiness (prompt cache affinity)
  --no-compression                      Disable tool-output compression & cross-turn dedup
  --no-setup                            Skip automatic first-run onboarding wizard
  --json                                Emit structured JSON output in single-prompt / doctor / eval mode
  -v, --version                         Print version and exit
  -h, --help                            Show this help
`);
    return;
  }

  // Extract global launcher flags anywhere in argv (supports both `--flag val` and `--flag=val`)
  const cliOverrides = {};
  let jsonOutput = false;
  let skipOnboarding = false;
  const consumeOption = (idx, flagName, inlineVal) => {
    if (inlineVal !== undefined) {
      args.splice(idx, 1);
      return inlineVal;
    }
    if (args[idx + 1] !== undefined) {
      const val = args[idx + 1];
      args.splice(idx, 2);
      return val;
    }
    return undefined;
  };
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (raw === '--') break;
    if (raw === '--json') {
      jsonOutput = true;
      args.splice(i, 1);
      i--;
      continue;
    }
    if (raw === '--sticky') {
      cliOverrides.routing = { ...cliOverrides.routing, sessionStickiness: true };
      args.splice(i, 1);
      i--;
      continue;
    }
    if (raw === '--no-sticky') {
      cliOverrides.routing = { ...cliOverrides.routing, sessionStickiness: false };
      args.splice(i, 1);
      i--;
      continue;
    }
    if (raw === '--no-compression') {
      cliOverrides.toolCompression = { enabled: false };
      args.splice(i, 1);
      i--;
      continue;
    }
    if (raw === '--no-setup' || raw === '--skip-onboarding') {
      skipOnboarding = true;
      args.splice(i, 1);
      i--;
      continue;
    }
    const eqIdx = raw.indexOf('=');
    const flag = eqIdx !== -1 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx !== -1 ? raw.slice(eqIdx + 1) : undefined;
    if (flag === '--provider') {
      const val = consumeOption(i, flag, inlineVal);
      if (val !== undefined) { cliOverrides.provider = val; i--; }
    } else if (flag === '--model' || flag === '-m') {
      const val = consumeOption(i, flag, inlineVal);
      if (val !== undefined) { cliOverrides.model = val; i--; }
    } else if (flag === '--base-url') {
      const val = consumeOption(i, flag, inlineVal);
      if (val !== undefined) { cliOverrides.baseUrl = val; i--; }
    } else if (flag === '--api-key') {
      const val = consumeOption(i, flag, inlineVal);
      if (val !== undefined) { cliOverrides.apiKey = val; i--; }
    } else if (flag === '--config') {
      const val = consumeOption(i, flag, inlineVal);
      if (val !== undefined) { cliOverrides.configPath = val; i--; }
    } else if (flag === '--context-length' || flag === '--num-ctx') {
      const val = consumeOption(i, flag, inlineVal);
      if (val !== undefined) {
        const parsed = Number(val);
        if (Number.isFinite(parsed) && parsed > 0) cliOverrides.contextLength = Math.floor(parsed);
        i--;
      }
    } else if (flag === '--workspace' || flag === '--cwd') {
      const val = consumeOption(i, flag, inlineVal);
      if (val !== undefined) { cliOverrides.workspaceDir = val; i--; }
    } else if (flag === '--strategy') {
      const val = consumeOption(i, flag, inlineVal);
      if (val !== undefined) {
        cliOverrides.routing = { ...cliOverrides.routing, strategy: val.trim().toLowerCase().replace(/-/g, '_') };
        i--;
      }
    } else if (flag === '--style' || flag === '--output-style') {
      const val = consumeOption(i, flag, inlineVal);
      if (val !== undefined) {
        cliOverrides.outputStyle = val.trim().toLowerCase();
        i--;
      }
    }
  }

  // Subcommand: init (npx omega-harness init [dir] [--force])
  if (args[0] === 'init' || args.includes('--init')) {
    const { runInitCommand } = await loadCliInit();
    const dirArg = args[1] && !args[1].startsWith('-') ? args[1] : process.cwd();
    const force = args.includes('--force') || args.includes('-f');
    await runInitCommand({ targetDir: dirArg, force });
    return;
  }

  // Subcommand: setup / onboard (interactive first-run provider & encrypted key wizard)
  if (args[0] === 'setup' || args[0] === 'onboard') {
    const { runOnboardingWizard } = await loadOnboarding();
    await runOnboardingWizard();
    return;
  }

  // Subcommand: doctor / check (environment, API keys, local runtimes, and optional --live probe)
  if (args[0] === 'doctor' || args[0] === 'check') {
    const { runDoctor } = await loadDoctor();
    const liveTest = args.includes('--live') || args.includes('--test');
    const targetSpec = args.slice(1).find((a) => !a.startsWith('-'));
    if (!jsonOutput && liveTest) {
      console.log(`${C.dim}Running live model connection test...${C.reset}`);
    }
    const report = await runDoctor({ targetSpec, liveTest, configOverrides: cliOverrides });
    if (jsonOutput) {
      origConsoleLog(JSON.stringify(report, null, 2));
    } else {
      console.log(`\n${C.bold}${C.skyBlue}OMega Doctor${C.reset} ${C.dim}(v${PKG_VERSION})${C.reset}`);
      for (const c of report.checks) {
        const icon = c.status === 'ok' ? `${C.green}✓${C.reset}` : c.status === 'warn' ? `${C.yellow}!${C.reset}` : `${C.red}✗${C.reset}`;
        console.log(`  ${icon} ${C.bold}${c.label}:${C.reset} ${c.detail}`);
        if (c.fix) {
          console.log(`    ${C.dim}→ ${c.fix}${C.reset}`);
        }
      }
      console.log('');
      if (report.ok) {
        console.log(`${C.green}All checks passed.${C.reset}${!liveTest ? ` ${C.dim}Tip: run \`om doctor --live\` to test an actual model call.${C.reset}` : ''}\n`);
      } else {
        console.log(`${C.red}Some checks failed.${C.reset} Follow the → fix hints above and re-run \`om doctor\`.\n`);
      }
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }

  // Subcommand: connect <provider/model> (1-line model switch & credential verification)
  if (args[0] === 'connect') {
    const spec = args[1];
    if (!spec) {
      console.error(`${C.red}Usage: om connect <provider/model>${C.reset}`);
      console.error(`${C.dim}Examples: om connect openai/gpt-4o-mini | om connect anthropic/claude-sonnet-4-5 | om connect mistral/mistral-small-latest | om connect ollama/qwen3:8b${C.reset}`);
      process.exit(1);
    }
    const { OMAgent } = await loadAgentModule();
    const agent = new OMAgent({ ...cliOverrides, reloadEnv: true });
    try {
      agent.use(spec, true);
      console.log(`${C.green}✓ Connected default model:${C.reset} ${C.bold}${agent.config.provider}/${agent.config.model}${C.reset}`);
      if (args.includes('--test') || args.includes('--live')) {
        const { testProviderConnection } = await import('../dist/providers/index.js');
        console.log(`${C.dim}Testing connection...${C.reset}`);
        const probe = await testProviderConnection({ ...agent.config, provider: agent.config.provider, model: agent.config.model });
        if (probe.ok) {
          console.log(`${C.green}✓ Live test passed (${probe.latencyMs}ms):${C.reset} ${probe.reply || 'OK'}`);
        } else {
          console.error(`${C.red}✗ Live test failed:${C.reset} ${probe.error}`);
          process.exitCode = 1;
        }
      } else {
        console.log(`${C.dim}Tip: run \`om doctor --live\` or \`om "Hello"\` to test it now.${C.reset}`);
      }
    } catch (err) {
      console.error(`${C.red}✗ ${err.message}${C.reset}`);
      process.exitCode = 1;
    } finally {
      await agent.close();
    }
    return;
  }

  // Subcommand: eval (automated task-accuracy eval suite)
  if (args[0] === 'eval') {
    const { runEvalSuite } = await loadEvalRunner();
    const provider = cliOverrides.provider || 'mock';
    const model = cliOverrides.model || (provider === 'mock' ? 'mock-eval' : 'auto');
    if (!jsonOutput) {
      console.log(`${C.skyBlue}Running OMega Task-Accuracy Eval Suite${C.reset} (${C.bold}${provider}/${model}${C.reset})...`);
    }
    const report = await runEvalSuite({ provider, model });
    if (jsonOutput) {
      origConsoleLog(JSON.stringify(report, null, 2));
    } else {
      for (const r of report.results) {
        const badge = r.pass ? `${C.green}PASS${C.reset}` : `${C.red}FAIL${C.reset}`;
        const tools = r.toolCalls.length > 0 ? ` ${C.dim}[${r.toolCalls.join(' -> ')}]${C.reset}` : '';
        console.log(`  [${badge}] ${r.id.padEnd(20)} ${C.dim}(${r.latencyMs}ms)${C.reset}${tools}`);
        if (!r.pass) console.log(`         ${C.red}${r.reason}${C.reset}`);
      }
      console.log(`\n${C.bold}Score:${C.reset} ${report.passed}/${report.total} (${report.passRate}%) | Avg latency: ${report.avgLatencyMs}ms\n`);
    }
    if (report.passed < report.total) process.exitCode = 1;
    return;
  }

  // Subcommand: keys (omega keys set <provider> <k1,k2> | list | delete <provider>)
  if (args[0] === 'keys') {
    const { EncryptedKeyVault } = await loadKeyVault();
    const vault = new EncryptedKeyVault();
    const action = (args[1] || 'list').toLowerCase();
    try {
      vault.load();
    } catch (err) {
      console.error(`${C.red}Failed to unlock key vault: ${err.message}${C.reset}`);
      process.exit(1);
    }
    if (action === 'list') {
      const providers = vault.listProviders();
      if (providers.length === 0) {
        console.log(`${C.dim}No encrypted keys stored yet (${vault.filePath}).${C.reset}`);
      } else {
        console.log(`${C.bold}Encrypted Key Vault (${vault.filePath}):${C.reset}`);
        for (const p of providers) {
          console.log(`  - ${C.cyan}${p}${C.reset}: ${vault.getKeys(p).length} key(s)`);
        }
      }
      return;
    }
    if (action === 'set') {
      const prov = args[2];
      const rawKeys = args[3];
      if (!prov || !rawKeys) {
        console.error(`${C.red}Usage: omega keys set <provider> <key1[,key2,...]>${C.reset}`);
        process.exit(1);
      }
      const list = rawKeys.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
      vault.setKeys(prov, list);
      vault.save();
      console.log(`${C.green}Saved ${list.length} encrypted key(s) for '${prov}' in ${vault.filePath}.${C.reset}`);
      return;
    }
    if (action === 'delete' || action === 'rm') {
      const prov = args[2];
      if (!prov) {
        console.error(`${C.red}Usage: omega keys delete <provider>${C.reset}`);
        process.exit(1);
      }
      const removed = vault.deleteProvider(prov);
      vault.save();
      console.log(removed ? `${C.green}Removed encrypted keys for '${prov}'.${C.reset}` : `${C.yellow}No keys stored for '${prov}'.${C.reset}`);
      return;
    }
    console.error(`${C.red}Usage: omega keys <list|set|delete>${C.reset}`);
    process.exit(1);
  }

  // Subcommand: pull (omega pull hf:<org>/<model>)
  if (args[0] === 'pull') {
    const { parseHuggingFaceModelRef, pullHuggingFaceModel } = await loadHuggingFace();
    const modelArg = args[1];
    if (!modelArg || modelArg.startsWith('-')) {
      console.error(`${C.red}Usage: omega pull hf:<org>/<model> [--force]${C.reset}`);
      process.exit(1);
    }
    const force = args.includes('--force') || args.includes('-f');
    const ref = parseHuggingFaceModelRef(modelArg, { allowBareRepoId: true });
    if (!ref) {
      console.error(`${C.red}Invalid Hugging Face model '${modelArg}'. Expected: hf:<org>/<model> (e.g. hf:google/gemma-3-4b-it)${C.reset}`);
      process.exit(1);
    }
    console.log(`${C.skyBlue}> Pulling ${C.bold}${ref.repoId}${C.reset}${C.skyBlue} from Hugging Face Hub...${C.reset}`);
    try {
      const pulled = await pullHuggingFaceModel(modelArg, {
        force,
        onProgress: (p) => {
          const pct = p.totalBytes > 0 ? Math.min(100, Math.round((p.bytesDownloaded / p.totalBytes) * 100)) : 100;
          const status = p.skipped ? 'cached' : `${pct}%`;
          if (output.isTTY) {
            output.write(`\r  [${p.index}/${p.totalFiles}] ${p.file} (${status})   `);
            if (p.skipped || (p.totalBytes > 0 && p.bytesDownloaded >= p.totalBytes)) output.write('\n');
          }
        }
      });
      if (pulled.reusedExisting) {
        console.log(`${C.green}✓ Already installed locally:${C.reset} ${pulled.id} (${C.dim}${pulled.dir}${C.reset})`);
      } else {
        console.log(`${C.green}✓ Ready:${C.reset} ${pulled.id} (${pulled.downloadedFiles.length} downloaded, ${pulled.skippedFiles.length} cached) -> ${C.dim}${pulled.dir}${C.reset}`);
      }
    } catch (err) {
      console.error(`${C.red}x Pull failed:${C.reset} ${err.message}`);
      process.exit(1);
    }
    return;
  }

  // Subcommand: run (omega run hf:<org>/<model> [--cloud|--router|--local] [--ui|--gateway] [prompt])
  let launchGatewayAfterRun = false;
  const runOverrides = {};
  if (args[0] === 'run') {
    args.shift();
    const modelArg = args.shift();
    if (!modelArg || modelArg.startsWith('-')) {
      console.error(`${C.red}Usage: omega run hf:<org>/<model> [--cloud | --local] [--ui] [prompt]${C.reset}`);
      process.exit(1);
    }
    const useCloudRouter = args.includes('--cloud') || args.includes('--router');
    const forcePull = args.includes('--force') || args.includes('-f');
    launchGatewayAfterRun = args.includes('--ui') || args.includes('--web') || args.includes('--gateway');
    for (const flag of ['--cloud', '--router', '--local', '--ui', '--web', '--gateway', '--force', '-f']) {
      let idx;
      while ((idx = args.indexOf(flag)) !== -1) args.splice(idx, 1);
    }

    const { parseHuggingFaceModelRef, pullHuggingFaceModel, getHuggingFaceToken } = await loadHuggingFace();
    const hfRef = parseHuggingFaceModelRef(modelArg, { allowBareRepoId: true });
    if (hfRef) {
      if (useCloudRouter) {
        if (!getHuggingFaceToken()) {
          console.error(`${C.red}x HF_TOKEN is required for Hugging Face Inference Router (--cloud).${C.reset}`);
          console.error(`${C.dim}  Set HF_TOKEN=hf_... in your environment or .env, or omit --cloud to run locally.${C.reset}`);
          process.exit(1);
        }
        runOverrides.provider = 'huggingface';
        runOverrides.model = hfRef.repoId;
        console.log(`${C.skyBlue}> Routing ${C.bold}${hfRef.repoId}${C.reset}${C.skyBlue} via Hugging Face Inference Router${C.reset}`);
      } else {
        console.log(`${C.skyBlue}> Resolving ${C.bold}${hfRef.repoId}${C.reset}${C.skyBlue} for local zero-port execution...${C.reset}`);
        try {
          const pulled = await pullHuggingFaceModel(modelArg, {
            force: forcePull,
            onProgress: (p) => {
              const pct = p.totalBytes > 0 ? Math.min(100, Math.round((p.bytesDownloaded / p.totalBytes) * 100)) : 100;
              const status = p.skipped ? 'cached' : `${pct}%`;
              if (output.isTTY) {
                output.write(`\r  [${p.index}/${p.totalFiles}] ${p.file} (${status})   `);
                if (p.skipped || (p.totalBytes > 0 && p.bytesDownloaded >= p.totalBytes)) output.write('\n');
              }
            }
          });
          if (pulled.reusedExisting) {
            console.log(`${C.green}✓ Using local model:${C.reset} ${pulled.id} (${C.dim}${pulled.dir}${C.reset})`);
          } else {
            console.log(`${C.green}✓ Pulled local model:${C.reset} ${pulled.id} -> ${C.dim}${pulled.dir}${C.reset}`);
          }
          runOverrides.provider = 'local';
          runOverrides.model = pulled.id;
        } catch (err) {
          console.error(`${C.red}x Failed to pull '${hfRef.repoId}':${C.reset} ${err.message}`);
          process.exit(1);
        }
      }
    } else {
      runOverrides.provider = useCloudRouter ? 'huggingface' : 'local';
      runOverrides.model = modelArg;
    }

    if (launchGatewayAfterRun) {
      const { startGateway } = await loadGateway();
      await startGateway(runOverrides);
      return;
    }
  }

  // Subcommand: gateway
  if (args[0] === 'gateway' || args.includes('--gateway')) {
    const { startGateway } = await loadGateway();
    await startGateway(cliOverrides);
    return;
  }

  // Subcommand: cleanup / clean (clear .om_snapshots and .om-worktrees)
  if (args[0] === 'cleanup' || args[0] === 'clean') {
    const [{ WorkspaceSnapshotManager }, { OMGitManager }] = await Promise.all([
      import('../dist/snapshot.js'),
      import('../dist/git.js')
    ]);
    const wsDir = cliOverrides.workspaceDir || process.cwd();
    const snapRes = new WorkspaceSnapshotManager(wsDir).clearAll();
    const wtRes = new OMGitManager(wsDir).clearWorktrees();
    console.log(
      `${C.green}Workspace cleaned:${C.reset} removed ${snapRes.removedSnapshots} snapshot(s), ` +
      `${wtRes.removedWorktrees} worktree(s), and pruned ${wtRes.prunedBranches} orphaned branch(es).`
    );
    return;
  }

  // Subcommand: recommend (om recommend [hf:<org>/<model>] [--json])
  if (args[0] === 'recommend' || args[0] === 'fit') {
    const { detectSystemHardware } = await loadDeviceSpecs();
    const { buildLocalRecommendationReport, inspectHuggingFaceRepoForHardware } = await loadModelAdvisor();
    const repoArg = args[1] && !args[1].startsWith('-') ? args[1] : undefined;
    try {
      const hardware = await detectSystemHardware();
      if (repoArg) {
        if (!jsonOutput) {
          console.log(`${C.skyBlue}> Inspecting ${C.bold}${repoArg}${C.reset}${C.skyBlue} for your hardware...${C.reset}`);
        }
        const result = await inspectHuggingFaceRepoForHardware(repoArg, hardware);
        if (jsonOutput) {
          origConsoleLog(JSON.stringify(result, null, 2));
          return;
        }
        printHfRepoRecommendation(result);
      } else {
        const report = buildLocalRecommendationReport(hardware);
        if (jsonOutput) {
          origConsoleLog(JSON.stringify(report, null, 2));
          return;
        }
        printLocalRecommendationReport(report);
      }
    } catch (err) {
      if (jsonOutput) {
        origConsoleLog(JSON.stringify({ success: false, error: err.message }, null, 2));
      } else {
        console.error(`${C.red}x Recommendation failed:${C.reset} ${err.message}`);
      }
      process.exit(1);
    }
    return;
  }

  // Subcommand: models / list-models
  if (args[0] === 'models' || args[0] === 'list-models' || args[0] === 'listmodels' || args.includes('--models')) {
    const { OMAgent } = await loadAgentModule();
    const providerArg = args[1] && !args[1].startsWith('-') ? args[1] : undefined;
    const agent = new OMAgent(cliOverrides);
    await handleListModels(agent, providerArg);
    return;
  }

  const overrides = { ...runOverrides, ...cliOverrides };

  if (args[0] === 'heal') {
    const { OMAgent } = await loadAgentModule();
    const { OMSelfHealer } = await loadSelfHealer();
    const healArgs = args.slice(1);
    let testCommand = undefined;
    let autoCommit = false;
    let maxSubagentSteps = undefined;
    const errorParts = [];
    for (let i = 0; i < healArgs.length; i++) {
      if (healArgs[i] === '--test' && healArgs[i + 1]) {
        testCommand = healArgs[++i];
      } else if (healArgs[i] === '--auto-commit') {
        autoCommit = true;
      } else if (healArgs[i] === '--max-steps' && healArgs[i + 1]) {
        maxSubagentSteps = Number(healArgs[++i]);
      } else {
        errorParts.push(healArgs[i]);
      }
    }
    const errorMessage = errorParts.join(' ').trim();
    if (!errorMessage) {
      console.error(`${C.red}Usage: om heal "<error or stack trace>" [--test "<cmd>"] [--auto-commit] [--max-steps <n>]${C.reset}`);
      process.exit(1);
    }
    const healAgent = new OMAgent(overrides);
    await healAgent.init();
    try {
      const res = await OMSelfHealer.heal(
        healAgent,
        { error: errorMessage, source: 'unhandled_error' },
        {
          enabled: true,
          autoCommit,
          ...(testCommand ? { testCommand } : {}),
          ...(Number.isFinite(maxSubagentSteps) ? { maxSubagentSteps } : {})
        }
      );
      console.log(JSON.stringify(res, null, 2));
      if (!res.healed) process.exitCode = 1;
    } finally {
      await healAgent.close();
    }
    return;
  }

  if (args[0] === 'distill') {
    const { OMAgent } = await loadAgentModule();
    const { distillMemory } = await loadDistiller();
    const distillAgent = new OMAgent(overrides);
    await distillAgent.init();
    const res = await distillMemory(distillAgent.memory, {}, distillAgent);
    console.log(JSON.stringify(res, null, 2));
    await distillAgent.close();
    return;
  }

  if (args[0] === 'service') {
    const { installService, uninstallService, getServiceStatus, startService, stopService, restartService } = await loadService();
    const action = args[1] || 'status';
    const modeIdx = args.indexOf('--mode');
    const mode = modeIdx !== -1 && args[modeIdx + 1] === 'daemon' ? 'daemon' : 'gateway';
    const dryRun = args.includes('--dry-run');
    const cliPath = fileURLToPath(import.meta.url);
    const serviceOpts = {
      mode,
      cliPath,
      workspaceDir: overrides.workspaceDir || process.cwd(),
      memoryDir: overrides.memoryDir || path.join(overrides.workspaceDir || process.cwd(), 'memory')
    };

    if (action === 'install') {
      const res = installService({ ...serviceOpts, dryRun });
      console.log(JSON.stringify(res, null, 2));
    } else if (action === 'start') {
      const res = startService({ ...serviceOpts, dryRun });
      console.log(JSON.stringify(res, null, 2));
    } else if (action === 'stop') {
      const res = stopService({ ...serviceOpts, dryRun });
      console.log(JSON.stringify(res, null, 2));
    } else if (action === 'restart') {
      const res = restartService({ ...serviceOpts, dryRun });
      console.log(JSON.stringify(res, null, 2));
    } else if (action === 'uninstall') {
      const res = uninstallService(serviceOpts);
      console.log(JSON.stringify(res, null, 2));
    } else {
      const res = getServiceStatus(serviceOpts);
      console.log(JSON.stringify(res, null, 2));
    }
    return;
  }

  if (args[0] === 'mcp') {
    const sub = (args[1] || 'status').toLowerCase();
    const { loadConfig } = await import('../dist/config.js');
    const { MCPCredentialStore } = await import('../dist/mcp/credentials.js');
    const { runInteractiveMcpOAuthFlow } = await import('../dist/mcp/oauth.js');
    const cfg = loadConfig(overrides);
    const store = new MCPCredentialStore();

    if (sub === 'status' || sub === 'list') {
      const tokens = store.list();
      if (jsonOutput || args.includes('--json')) {
        console.log(JSON.stringify({ credentialsDir: store.dir, tokens }, null, 2));
        return;
      }
      console.log(`${C.bold}MCP OAuth Credentials${C.reset} (${C.dim}${store.filePath}${C.reset})`);
      if (tokens.length === 0) {
        console.log(`  ${C.dim}No stored MCP OAuth tokens. Run 'om mcp auth <server>' to authenticate.${C.reset}`);
      } else {
        for (const t of tokens) {
          const stateTag = t.expired ? `${C.yellow}expired${C.reset}` : `${C.green}active${C.reset}`;
          const refreshTag = t.hasRefreshToken ? 'refreshable' : 'no-refresh';
          console.log(`  - ${C.skyBlue}${t.serverId}${C.reset} (${t.resourceUrl}) [${stateTag}, ${refreshTag}]`);
        }
      }
      return;
    }

    if (sub === 'logout' || sub === 'revoke') {
      const serverName = args[2];
      if (!serverName) {
        console.error(`${C.red}Usage: om mcp logout <server-name>${C.reset}`);
        process.exit(1);
      }
      const removed = store.delete(serverName);
      console.log(removed
        ? `${C.green}Removed stored OAuth token(s) for MCP server '${serverName}'.${C.reset}`
        : `${C.yellow}No stored OAuth token found for MCP server '${serverName}'.${C.reset}`);
      return;
    }

    if (sub === 'auth' || sub === 'login') {
      const serverName = args[2];
      if (!serverName) {
        console.error(`${C.red}Usage: om mcp auth <server-name> [--url=<resource-url>] [--no-browser]${C.reset}`);
        process.exit(1);
      }
      const serverCfg = cfg.mcpServers?.[serverName] || {};
      const urlFlag = args.find((a) => a.startsWith('--url='));
      const resourceUrl = (urlFlag ? urlFlag.slice('--url='.length) : '') || serverCfg.url;
      if (!resourceUrl) {
        console.error(`${C.red}MCP server '${serverName}' has no 'url' configured. Pass --url=https://... or add it to mcpServers in omega.config.json.${C.reset}`);
        process.exit(1);
      }
      const oauthCfg = serverCfg.oauth || {};
      const record = await runInteractiveMcpOAuthFlow({
        serverId: serverName,
        resourceUrl,
        discoveryUrl: oauthCfg.discoveryUrl,
        clientId: oauthCfg.clientId,
        clientSecret: oauthCfg.clientSecret,
        scopes: Array.isArray(oauthCfg.scopes) ? oauthCfg.scopes : undefined,
        credentialStore: store,
        openBrowser: !args.includes('--no-browser'),
        onAuthUrl: (authUrl) => {
          console.log(`\n${C.skyBlue}Authorize MCP server '${serverName}' in your browser:${C.reset}\n  ${authUrl}\n`);
          console.log(`${C.dim}Waiting for loopback OAuth 2.1 PKCE callback...${C.reset}`);
        }
      });
      console.log(`${C.green}Authenticated '${record.serverId}'${C.reset} (${record.resourceUrl}). Token saved to ${C.dim}${store.filePath}${C.reset}.`);
      return;
    }

    console.error(`${C.red}Unknown mcp subcommand '${sub}'. Use: om mcp auth <server> | om mcp status | om mcp logout <server>${C.reset}`);
    process.exit(1);
  }

  if (args[0] === 'telemetry') {
    const {
      readTelemetryRecords,
      summarizeTelemetry,
      formatTelemetryReport,
      resetTelemetry,
      resolveTelemetryPath
    } = await import('../dist/telemetry.js');

    if (args.includes('--reset')) {
      const removed = resetTelemetry();
      console.log(removed
        ? `${C.green}Cleared local telemetry log (${resolveTelemetryPath()}).${C.reset}`
        : `${C.yellow}No local telemetry log found at ${resolveTelemetryPath()}.${C.reset}`);
      return;
    }

    const daysFlag = args.find((a) => a.startsWith('--days='));
    const sinceDays = daysFlag ? Number(daysFlag.slice('--days='.length)) : 7;
    const records = readTelemetryRecords({ sinceDays: Number.isFinite(sinceDays) ? sinceDays : 7 });
    const summary = summarizeTelemetry(records);
    if (jsonOutput || args.includes('--json')) {
      console.log(JSON.stringify({ filePath: resolveTelemetryPath(), sinceDays, summary }, null, 2));
      return;
    }
    console.log(formatTelemetryReport(summary));
    console.log(`\n${C.dim}Local file: ${resolveTelemetryPath()} (window: last ${sinceDays} day(s))${C.reset}`);
    return;
  }

  // Auto-trigger first-run onboarding wizard in interactive TTY mode when no provider/key is configured
  const directPromptPreview = args.join(' ').trim();
  if (!directPromptPreview && !jsonOutput && !skipOnboarding && input.isTTY && output.isTTY) {
    try {
      const { needsFirstRunOnboarding, runOnboardingWizard } = await loadOnboarding();
      if (
        needsFirstRunOnboarding({
          hasExplicitProviderFlag: Boolean(cliOverrides.provider || cliOverrides.apiKey || cliOverrides.configPath || runOverrides.provider),
          isTTY: Boolean(input.isTTY && output.isTTY)
        })
      ) {
        const onboardRes = await runOnboardingWizard();
        if (onboardRes?.provider) overrides.provider = onboardRes.provider;
        if (onboardRes?.model) overrides.model = onboardRes.model;
      }
    } catch {
      // non-fatal: fall through to default startup
    }
  }

  const { OMAgent } = await loadAgentModule();
  const agent = new OMAgent(overrides);
  await agent.init();

  // Setup streaming event listeners for CLI (suppressed in --json mode so stdout stays valid JSON)
  let activeSpinner = null;
  const stopSpinner = () => {
    if (activeSpinner) {
      clearInterval(activeSpinner);
      activeSpinner = null;
      if (output.isTTY) output.write('\r\x1b[2K');
    }
  };
  const startSpinner = (label) => {
    stopSpinner();
    if (jsonOutput || !output.isTTY) return;
    const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    let idx = 0;
    const startedAt = Date.now();
    activeSpinner = setInterval(() => {
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
      output.write(`\r\x1b[2K${C.skyBlue}${frames[idx++ % frames.length]}${C.reset} ${C.dim}${label} (${elapsed}s)${C.reset}`);
    }, 100);
    activeSpinner.unref?.();
  };

  if (!jsonOutput) {
    agent.on('status', (payload) => {
      const msg = typeof payload === 'string' ? payload : payload?.message || '';
      if (msg) {
        stopSpinner();
        console.log(`${C.dim}[Status] ${msg}${C.reset}`);
      }
    });

    agent.on('thought', ({ step, content }) => {
      stopSpinner();
      console.log(`\n${C.magenta}[Step ${step} Thought]:${C.reset} ${C.dim}${content}${C.reset}`);
    });

    let toolTree = null;
    if (output.isTTY) {
      const tuiMod = await loadTui();
      toolTree = new tuiMod.ToolTreeRenderer(output);
    }

    agent.on('tool_start', (payload) => {
      stopSpinner();
      if (toolTree) {
        toolTree.onStart(payload);
      } else {
        console.log(`\n${C.skyBlue}[Tool Call]: ${C.bold}${payload.name}${C.reset}(${C.dim}${JSON.stringify(payload.args)}${C.reset})`);
      }
    });

    agent.on('tool_end', (payload) => {
      if (toolTree) {
        toolTree.onEnd(payload);
      } else {
        const status = payload.result?.success !== false ? `${C.skyBlue}+ Success${C.reset}` : `${C.red}x Failed${C.reset}`;
        console.log(`${C.gray}   └─ ${status} (${payload.durationMs}ms)`);
      }
    });

    agent.on('fallback', ({ fromProvider, fromModel, toProvider, toModel, reasonType }) => {
      stopSpinner();
      console.log(`\n${C.yellow}[Model Failover]:${C.reset} Handed off from ${C.bold}${fromProvider}/${fromModel}${C.reset} → ${C.skyBlue}${C.bold}${toProvider}/${toModel}${C.reset} (${reasonType})`);
    });

    agent.on('all_providers_failed', ({ primaryProvider, primaryModel, errors }) => {
      stopSpinner();
      console.error(`\n${C.red}[Model Failover Failed]:${C.reset} All providers failed (primary: ${C.bold}${primaryProvider}/${primaryModel}${C.reset}).`);
      if (Array.isArray(errors) && errors.length > 0) {
        for (const e of errors) console.error(`${C.red}  - ${e}${C.reset}`);
      }
    });
  }

  // If a prompt was provided directly via command line: `om "inspect disk"`
  const directPrompt = args.join(' ').trim();
  if (directPrompt) {
    if (!jsonOutput) {
      console.log(`${C.skyBlue}> Task:${C.reset} ${directPrompt} ${C.dim}[${agent.config.provider}/${agent.config.model}]${C.reset}`);
      startSpinner(`Thinking with ${agent.config.provider}/${agent.config.model}...`);
    }
    try {
      const res = await agent.run(directPrompt);
      stopSpinner();
      if (jsonOutput) {
        origConsoleLog(JSON.stringify({
          success: res.success !== false,
          content: res.content,
          provider: res.provider || agent.config.provider,
          model: res.model || agent.config.model,
          usage: res.usage,
          totalSteps: res.totalSteps ?? res.steps?.length ?? 0
        }, null, 2));
      } else {
        console.log(`\n${C.bold}${C.skyBlue}> Answer:${C.reset}\n${res.content}\n`);
      }
    } catch (err) {
      stopSpinner();
      if (jsonOutput) {
        origConsoleLog(JSON.stringify({ success: false, error: err.message }, null, 2));
      } else {
        console.error(`\n${C.red}Error:${C.reset} ${err.message}`);
      }
      process.exitCode = 1;
    } finally {
      stopSpinner();
      await agent.close();
    }
    return;
  }

  // Interactive REPL Mode
  agent.startWatching();
  printBanner(agent.config, agent.skills.list(), true, agent.sessionId);
  try {
    const sbMode = agent.config.security?.sandbox?.mode || 'auto';
    if (sbMode !== 'off') {
      const { detectSandboxBackend } = await import('../dist/skills/sandbox.js');
      const sbBackend = detectSandboxBackend(sbMode);
      if (sbBackend === 'none') {
        console.log(`${C.yellow}[Sandbox Notice]${C.reset} ${C.dim}No OS sandbox backend detected (sandboxBackend=none). Install bubblewrap (Linux) or set security.sandbox.strict=true to enforce isolation.${C.reset}`);
      }
    }
  } catch {
    // non-fatal sandbox probe
  }
  console.log(`${C.white}Welcome to OMega!${C.reset} ${C.dim}Type your task below, or ${C.reset}${C.skyBlue}/help${C.reset}${C.dim} for commands. Press Ctrl+C to exit.${C.reset}\n`);

  agent.on('config_updated', ({ provider, model }) => {
    updateBannerInPlace({ provider, model }, agent.skills.list(), agent.sessionId);
  });

  const tui = await loadTui();
  const wsDir = agent.config.workspaceDir || process.cwd();
  const rl = readline.createInterface({
    input,
    output,
    completer: tui.createAtCompleter(wsDir)
  });

  while (true) {
    try {
      const line = await rl.question(`${C.bold}${C.skyBlue}om > ${C.reset}`);
      if (linesSinceBanner !== null) {
        linesSinceBanner += 1;
      }
      const trimmed = line.trim();

      if (!trimmed) continue;

      if (trimmed === '/exit' || trimmed === '/quit') {
        agent.stopWatching();
        console.log(`${C.gray}Goodbye!${C.reset}`);
        rl.close();
        break;
      }

      if (trimmed === '/help') {
        printHelp();
        continue;
      }

      // Check for ModelService.ListModels / /models commands
      if (
        /^(?:\/?models|\/?listmodels|\/?list-models|\/?modelservice\.listmodels|modelservice\.listmodels)(?:\s+|$)/i.test(trimmed) ||
        /^\/model\s+list\b/i.test(trimmed)
      ) {
        const parts = trimmed.replace(/^\//, '').split(/\s+/);
        let targetProvider;
        if (parts[0].toLowerCase() === 'model' && parts[1]?.toLowerCase() === 'list') {
          targetProvider = parts[2];
        } else if (parts.length > 1 && parts[1].toLowerCase() !== 'list') {
          targetProvider = parts[1];
        }
        await handleListModels(agent, targetProvider);
        continue;
      }

      const cmdInput = /^(?:provider|provide|model)\b/i.test(trimmed) ? `/${trimmed}` : trimmed;

      if (
        cmdInput.startsWith('/provider') ||
        cmdInput.startsWith('/provide') ||
        /^\/(gemini|google|openai|gpt|chatgpt|anthropic|claude|deepseek|kimi|moonshot|qwen|dashscope|glm|zhipu|vllm|lmstudio|om|omega|mock)(\s+|$)/i.test(cmdInput)
      ) {
        const isDirect = !cmdInput.startsWith('/provide');
        const parts = cmdInput.slice(1).split(/\s+/);
        if (!isDirect && parts.length === 1) {
          console.log(`\n${C.bold}Active Provider:${C.reset} ${C.skyBlue}${agent.config.provider}${C.reset} [${C.skyBlue}${agent.config.model}${C.reset}]`);
          console.log(`${C.gray}Available providers:${C.reset} gemini, openai (gpt), anthropic (claude), vllm, lmstudio, om`);
          console.log(`${C.dim}Usage: /provider <name> [model] (or /gemini, /claude, /gpt, /om)${C.reset}\n`);
        } else {
          const newProvider = (isDirect ? parts[0] : parts[1]).toLowerCase();
          const rawModel = (isDirect ? parts.slice(1) : parts.slice(2)).join('-').toLowerCase();
          let newModel = rawModel || undefined;
          if (newModel) {
            if ((newProvider === 'gemini' || newProvider === 'google') && !newModel.startsWith('gemini-')) {
              newModel = `gemini-${newModel}`;
            } else if ((newProvider === 'anthropic' || newProvider === 'claude') && !newModel.startsWith('claude-')) {
              newModel = `claude-${newModel}`;
            } else if ((newProvider === 'openai' || newProvider === 'gpt' || newProvider === 'chatgpt') && !newModel.startsWith('gpt-') && !newModel.startsWith('o1') && !newModel.startsWith('o3')) {
              newModel = `gpt-${newModel}`;
            }
          }
          try {
            agent.setProvider(newProvider, newModel);
            console.log(`${C.skyBlue}+ Switched provider to:${C.reset} ${C.skyBlue}${agent.config.provider}${C.reset} [${C.bold}${agent.config.model}${C.reset}]\n`);
          } catch (err) {
            console.log(`\n${C.red}x ${err.message}${C.reset}\n`);
          }
        }
        continue;
      }

      if (cmdInput.startsWith('/model')) {
        const parts = cmdInput.split(/\s+/);
        if (parts.length === 1) {
          console.log(`\n${C.bold}Active Model:${C.reset} ${C.skyBlue}${agent.config.model}${C.reset} (${C.skyBlue}${agent.config.provider}${C.reset})`);
          console.log(`${C.dim}Usage: /model <model-name> (use /models to see available models)${C.reset}\n`);
        } else {
          const rawModel = parts.slice(1).join('-').toLowerCase();
          let normalizedModel = rawModel;
          if (agent.config.provider === 'gemini' && !rawModel.startsWith('gemini-') && !rawModel.startsWith('models/')) {
            normalizedModel = `gemini-${rawModel}`;
          } else if (agent.config.provider === 'anthropic' && !rawModel.startsWith('claude-')) {
            normalizedModel = `claude-${rawModel}`;
          }
          try {
            agent.setProvider(agent.config.provider, normalizedModel);
            console.log(`${C.skyBlue}+ Switched model to:${C.reset} ${C.bold}${agent.config.model}${C.reset} (${C.skyBlue}${agent.config.provider}${C.reset})\n`);
          } catch (err) {
            console.log(`\n${C.red}x ${err.message}${C.reset}\n`);
          }
        }
        continue;
      }

      if (trimmed.startsWith('/strategy')) {
        const VALID_STRATEGIES = [
          'priority', 'latency', 'round_robin', 'fill_first',
          'cost_optimized', 'context_optimized', 'quota_weighted', 'lkgp'
        ];
        const arg = trimmed.split(/\s+/)[1]?.toLowerCase().replace(/-/g, '_');
        if (!arg) {
          console.log(`\n${C.bold}Routing Strategy:${C.reset} ${C.skyBlue}${agent.config.routing?.strategy || 'priority'}${C.reset}`);
          console.log(`${C.dim}Available: ${VALID_STRATEGIES.join(', ')}${C.reset}\n`);
        } else if (!VALID_STRATEGIES.includes(arg)) {
          console.log(`\n${C.red}x Unknown strategy '${arg}'. Valid: ${VALID_STRATEGIES.join(', ')}${C.reset}\n`);
        } else {
          agent.config.routing = { ...agent.config.routing, strategy: arg };
          if (agent.router?.routingConfig) agent.router.routingConfig.strategy = arg;
          console.log(`\n${C.green}+ Routing strategy set to:${C.reset} ${C.skyBlue}${arg}${C.reset}\n`);
        }
        continue;
      }

      if (trimmed.startsWith('/privacy')) {
        const VALID_PRIVACY = ['local_only', 'cloud_cost_saver', 'hybrid_opt_in'];
        const arg = trimmed.split(/\s+/)[1]?.toLowerCase().replace(/-/g, '_');
        if (!arg) {
          console.log(`\n${C.bold}Privacy & Escalation Mode:${C.reset} ${C.skyBlue}${agent.config.routing?.privacyMode || 'local_only'}${C.reset}`);
          console.log(`${C.dim}Available: local_only (default, 100% private), cloud_cost_saver, hybrid_opt_in (redacted cloud escalation)${C.reset}\n`);
        } else if (!VALID_PRIVACY.includes(arg)) {
          console.log(`\n${C.red}x Unknown privacy mode '${arg}'. Valid: ${VALID_PRIVACY.join(', ')}${C.reset}\n`);
        } else {
          agent.config.routing = { ...agent.config.routing, privacyMode: arg };
          if (agent.router?.routingConfig) agent.router.routingConfig.privacyMode = arg;
          console.log(`${C.skyBlue}+ Privacy mode set to:${C.reset} ${C.bold}${arg}${C.reset}\n`);
        }
        continue;
      }

      if (trimmed.startsWith('/style')) {
        const VALID_STYLES = ['default', 'terse', 'less-code', 'action-first'];
        const arg = trimmed.split(/\s+/)[1]?.toLowerCase();
        if (!arg) {
          console.log(`\n${C.bold}Output Style:${C.reset} ${C.skyBlue}${agent.config.outputStyle || 'default'}${C.reset}`);
          console.log(`${C.dim}Available: ${VALID_STYLES.join(', ')}${C.reset}\n`);
        } else if (!VALID_STYLES.includes(arg)) {
          console.log(`\n${C.red}x Unknown style '${arg}'. Valid: ${VALID_STYLES.join(', ')}${C.reset}\n`);
        } else {
          agent.config.outputStyle = arg;
          console.log(`\n${C.green}+ Output style set to:${C.reset} ${C.skyBlue}${arg}${C.reset}\n`);
        }
        continue;
      }

      if (trimmed.startsWith('/sticky')) {
        const arg = trimmed.split(/\s+/)[1]?.toLowerCase();
        if (!arg) {
          console.log(`\n${C.bold}Session Stickiness:${C.reset} ${agent.config.routing?.sessionStickiness ? `${C.green}on${C.reset}` : `${C.dim}off${C.reset}`}`);
          console.log(`${C.dim}Usage: /sticky on | /sticky off${C.reset}\n`);
        } else {
          const next = arg === 'on' || arg === 'true' || arg === '1';
          agent.config.routing = { ...agent.config.routing, sessionStickiness: next };
          if (agent.router?.routingConfig) agent.router.routingConfig.sessionStickiness = next;
          console.log(`\n${C.green}+ Session stickiness:${C.reset} ${next ? `${C.green}on${C.reset}` : `${C.yellow}off${C.reset}`}\n`);
        }
        continue;
      }

      if (trimmed.startsWith('/compression')) {
        const arg = trimmed.split(/\s+/)[1]?.toLowerCase();
        const curr = agent.config.toolCompression === false
          ? false
          : (typeof agent.config.toolCompression === 'object' && agent.config.toolCompression !== null
            ? agent.config.toolCompression.enabled !== false
            : true);
        if (!arg) {
          console.log(`\n${C.bold}Tool Compression:${C.reset} ${curr ? `${C.green}on${C.reset}` : `${C.dim}off${C.reset}`}`);
          console.log(`${C.dim}Usage: /compression on | /compression off${C.reset}\n`);
        } else {
          const next = arg === 'on' || arg === 'true' || arg === '1';
          const prevObj = typeof agent.config.toolCompression === 'object' && agent.config.toolCompression !== null ? agent.config.toolCompression : {};
          agent.config.toolCompression = { ...prevObj, enabled: next };
          console.log(`\n${C.green}+ Tool compression:${C.reset} ${next ? `${C.green}on${C.reset}` : `${C.yellow}off${C.reset}`}\n`);
        }
        continue;
      }

      if (trimmed === '/setup' || trimmed === '/onboard') {
        try {
          rl.pause();
          const { runOnboardingWizard } = await loadOnboarding();
          const res = await runOnboardingWizard();
          if (res?.provider) {
            agent.setProvider(res.provider, res.model);
          }
        } catch (err) {
          console.log(`\n${C.red}x Setup failed: ${err.message}${C.reset}\n`);
        } finally {
          rl.resume();
        }
        continue;
      }

      if (trimmed.startsWith('/recommend')) {
        const repoArg = trimmed.split(/\s+/)[1];
        try {
          const { detectSystemHardware } = await loadDeviceSpecs();
          const { buildLocalRecommendationReport, inspectHuggingFaceRepoForHardware } = await loadModelAdvisor();
          const hardware = await detectSystemHardware();
          if (repoArg) {
            console.log(`\n${C.skyBlue}> Inspecting ${C.bold}${repoArg}${C.reset}${C.skyBlue} for your hardware...${C.reset}`);
            const result = await inspectHuggingFaceRepoForHardware(repoArg, hardware);
            printHfRepoRecommendation(result);
          } else {
            const report = buildLocalRecommendationReport(hardware);
            printLocalRecommendationReport(report);
          }
        } catch (err) {
          console.log(`\n${C.red}x ${err.message}${C.reset}\n`);
        }
        continue;
      }

      if (trimmed === '/skills') {
        const currentSkills = agent.skills.list();
        console.log(`\n${C.bold}Loaded Skills (${currentSkills.length}):${C.reset}`);
        for (const s of currentSkills) {
          console.log(`  ${C.skyBlue}* ${s.name}${C.reset} - ${C.gray}${s.description}${C.reset}`);
        }
        console.log('');
        continue;
      }

      if (trimmed === '/clear') {
        agent.clearCurrentSession();
        printBanner(agent.config, agent.skills.list(), true, agent.sessionId);
        console.log(`${C.green}Page cleared.${C.reset}\n`);
        continue;
      }

      if (trimmed === '/cleanup' || trimmed === '/clean') {
        const snapRes = typeof agent.snapshots?.clearAll === 'function'
          ? agent.snapshots.clearAll()
          : { removedSnapshots: 0 };
        const wtRes = typeof agent.git?.clearWorktrees === 'function'
          ? agent.git.clearWorktrees()
          : { removedWorktrees: 0, prunedBranches: 0 };
        console.log(
          `\n${C.green}Workspace cleaned:${C.reset} removed ${snapRes.removedSnapshots} snapshot(s), ` +
          `${wtRes.removedWorktrees} worktree(s), and pruned ${wtRes.prunedBranches} orphaned branch(es).\n`
        );
        continue;
      }

      if (trimmed === '/new') {
        agent.reset();
        printBanner(agent.config, agent.skills.list(), true, agent.sessionId);
        console.log(`${C.green}Started new session (${agent.sessionId}).${C.reset}\n`);
        continue;
      }

      if (trimmed === '/gateway') {
        await agent.close();
        rl.close();
        const { startGateway } = await loadGateway();
        await startGateway();
        break;
      }

      if (trimmed.startsWith('/')) {
        const slashName = trimmed.replace(/^\//, '').split(/\s+/)[0]?.toLowerCase();
        if (
          slashName === 'cloud' ||
          slashName === 'local' ||
          slashName === 'spec' ||
          slashName === 'learn' ||
          agent.skills.has(slashName)
        ) {
          // Run agent with the workflow directive or control slash command
          const res = await agent.run(trimmed);
          console.log(`\n${C.bold}${C.skyBlue}> Answer:${C.reset}\n${res.content}\n`);
          continue;
        }
        console.log(`\n${C.red}x Unknown slash command: ${trimmed}.${C.reset} Type ${C.skyBlue}/help${C.reset} to see available commands.\n`);
        continue;
      }

      // Expand @file / @diff mentions before running agent
      const { expandedPrompt, attachedFiles, attachedDiff } = tui.expandAtMentions(trimmed, wsDir);
      if (attachedFiles.length > 0 || attachedDiff) {
        const tags = [...attachedFiles.map((f) => `@${f}`), ...(attachedDiff ? ['@diff'] : [])].join(', ');
        console.log(`${C.dim}  Attached context: ${tags}${C.reset}`);
      }

      // Run Agent + render live status HUD
      const turnStart = Date.now();
      const res = await agent.run(expandedPrompt);
      const turnDurationMs = Date.now() - turnStart;
      console.log(`\n${C.bold}${C.skyBlue}> Answer:${C.reset}\n${res.content}\n`);
      console.log(tui.formatStatusHud({
        provider: res.provider || agent.config.provider,
        model: res.model || agent.config.model,
        promptTokens: res.usage?.promptTokens,
        completionTokens: res.usage?.completionTokens,
        cachedTokens: res.usage?.cachedTokens || res.usage?.cached_tokens,
        contextTokens: agent.lastContextUsage?.estimatedTokens || res.usage?.promptTokens,
        contextLimit: agent.lastContextUsage?.limitTokens || agent.config.contextLength,
        estimatedCostUsd: agent.router?.stats?.estimatedCostUsd,
        steps: res.totalSteps ?? res.steps?.length ?? 0,
        durationMs: turnDurationMs
      }));
      console.log('');
    } catch (err) {
      if (err.name === 'AbortError') {
        console.log('\nOperation cancelled.');
      } else {
        console.error(`\n${C.red}Error: ${err.message}${C.reset}\n`);
      }
    }
  }
}

main().catch((err) => {
  console.error('[Fatal OM Error]', err);
  process.exit(1);
});
