import fs from 'node:fs';
import { loadConfig } from '../config.js';
import {
  PROVIDER_CATALOG,
  parseModelSpec,
  resolveProviderApiKeys,
  testProviderConnection
} from '../providers/index.js';
import { ModelService } from '../modelService.js';

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  fix?: string;
}

export interface DoctorReport {
  ok: boolean;
  nodeVersion: string;
  activeProvider: string;
  activeModel: string;
  readyCloudProviders: string[];
  checks: DoctorCheckItem[];
}

async function probeHttpEndpoint(url: string, timeoutMs = 1200): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok || res.status < 500;
  } catch {
    return false;
  }
}

function checkNodeVersion(): DoctorCheckItem {
  const ver = process.versions.node;
  const [major, minor] = ver.split('.').map(Number);
  const ok = major > 20 || (major === 20 && minor >= 19);
  return {
    id: 'node',
    label: 'Node.js runtime',
    status: ok ? 'ok' : 'fail',
    detail: `v${ver} (requires >= 20.19.0)`,
    ...(ok ? {} : { fix: 'Upgrade Node.js to v20.19+ or v22 LTS from https://nodejs.org/' })
  };
}

export async function runDoctor(options: {
  targetSpec?: string;
  liveTest?: boolean;
  configOverrides?: Record<string, any>;
} = {}): Promise<DoctorReport> {
  const cfg = loadConfig(options.configOverrides || {});
  const checks: DoctorCheckItem[] = [checkNodeVersion()];

  let activeProvider = String(cfg.provider || 'auto');
  let activeModel = String(cfg.model || 'auto');
  if (options.targetSpec) {
    const parsed = parseModelSpec(options.targetSpec, activeProvider);
    activeProvider = parsed.provider;
    activeModel = parsed.model;
  }

  // 1. Config & env files
  const hasEnv = fs.existsSync('.env');
  const hasConfig = fs.existsSync('om.config.json');
  checks.push({
    id: 'config',
    label: 'Configuration',
    status: 'ok',
    detail: `Active: ${activeProvider}/${activeModel} (${hasConfig ? 'om.config.json' : 'defaults'}${hasEnv ? ' + .env' : ''})`
  });

  // 2. Cloud API keys scan
  const readyCloudProviders: string[] = [];
  for (const [id, info] of Object.entries(PROVIDER_CATALOG)) {
    if (info.isLocal || !info.envVar || id === 'openai-compatible') continue;
    const keys = resolveProviderApiKeys(id, cfg);
    if (keys.length > 0) {
      readyCloudProviders.push(id);
    }
  }
  checks.push({
    id: 'cloud_keys',
    label: 'Cloud API keys',
    status: readyCloudProviders.length > 0 ? 'ok' : 'warn',
    detail:
      readyCloudProviders.length > 0
        ? `Ready (${readyCloudProviders.length}): ${readyCloudProviders.join(', ')}`
        : 'None configured yet (local models still work with zero API keys)',
    ...(readyCloudProviders.length === 0
      ? { fix: 'Run `om setup` or `om keys set <provider> <API_KEY>` (e.g. openai, anthropic, mistral, gemini, openrouter).' }
      : {})
  });

  // 3. Active provider credentials check
  const activeInfo = PROVIDER_CATALOG[activeProvider];
  if (activeInfo && !activeInfo.isLocal && activeInfo.envVar && activeProvider !== 'openai-compatible') {
    const activeKeys = resolveProviderApiKeys(activeProvider, cfg);
    checks.push({
      id: 'active_credentials',
      label: `Active provider (${activeInfo.displayName})`,
      status: activeKeys.length > 0 ? 'ok' : 'fail',
      detail: activeKeys.length > 0 ? `${activeInfo.envVar} configured (${activeKeys.length} key)` : `${activeInfo.envVar} is missing`,
      ...(activeKeys.length === 0
        ? { fix: `Run \`om keys set ${activeProvider} <YOUR_KEY>\` or add \`${activeInfo.envVar}=...\` to .env.` }
        : {})
    });
  }

  // 4. Local runtimes & local disk models
  const [ollamaUp, lmStudioUp, localModels] = await Promise.all([
    probeHttpEndpoint(`${(process.env.OLLAMA_HOST || process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '')}/api/tags`),
    probeHttpEndpoint(`${(process.env.LMSTUDIO_BASE_URL || 'http://127.0.0.1:1234/v1').replace(/\/+$/, '')}/models`),
    ModelService.listLocalModels({ config: cfg, includeUnsupported: true }).catch(() => [])
  ]);
  const diskModels = localModels.filter((m) => m.localPath && fs.existsSync(m.localPath) && m.canGenerate !== false);
  const diskCount = diskModels.length;
  const formatCounts = new Map<string, number>();
  for (const m of diskModels) {
    const fmt = String(m.format || 'local').toLowerCase();
    formatCounts.set(fmt, (formatCounts.get(fmt) || 0) + 1);
  }
  const formatBreakdown =
    formatCounts.size > 0
      ? ` (${Array.from(formatCounts.entries())
          .map(([fmt, count]) => `${count} ${fmt}`)
          .join(', ')})`
      : '';
  const localSummary = [
    `disk models: ${diskCount}${formatBreakdown}`,
    `Ollama: ${ollamaUp ? 'running' : 'offline'}`,
    `LM Studio: ${lmStudioUp ? 'running' : 'offline'}`
  ].join(' · ');

  const needsLocalMissing =
    (activeProvider === 'ollama' && !ollamaUp) ||
    (activeProvider === 'lmstudio' && !lmStudioUp) ||
    (activeProvider === 'local' && diskCount === 0);

  checks.push({
    id: 'local_runtimes',
    label: 'Local models & runtimes',
    status: needsLocalMissing ? 'fail' : diskCount > 0 || ollamaUp || lmStudioUp ? 'ok' : 'warn',
    detail: localSummary,
    ...(needsLocalMissing
      ? { fix: activeInfo?.startHint || 'Start your local server or pull a model with `om pull hf:<org>/<model>`.' }
      : {})
  });

  // 5. Optional live 1-turn connection probe
  if (options.liveTest) {
    const probe = await testProviderConnection({
      ...cfg,
      provider: activeProvider,
      model: activeModel
    });
    checks.push({
      id: 'live_connection',
      label: `Live test (${probe.provider}/${probe.model})`,
      status: probe.ok ? 'ok' : 'fail',
      detail: probe.ok
        ? `Connected in ${probe.latencyMs}ms — reply: "${probe.reply || 'OK'}"`
        : probe.error || 'Connection failed',
      ...(probe.ok ? {} : { fix: 'Review the error message above, update your key/model, and re-run `om doctor --live`.' })
    });
  }

  return {
    ok: checks.every((c) => c.status !== 'fail'),
    nodeVersion: process.versions.node,
    activeProvider,
    activeModel,
    readyCloudProviders,
    checks
  };
}
