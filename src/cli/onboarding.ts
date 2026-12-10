import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { resolveProviderApiKeys, clearKeyVaultCache } from '../providers/index.js';
import { EncryptedKeyVault } from '../utils/keyVault.js';

export interface LocalRuntimeProbe {
  ollama: { available: boolean; models: string[] };
  lmstudio: { available: boolean; models: string[] };
}

export interface OnboardingChoice {
  id: string;
  label: string;
  provider: string;
  defaultModel: string;
  requiresKey: boolean;
  keyUrl?: string;
}

export const ONBOARDING_CHOICES: OnboardingChoice[] = [
  { id: '1', label: 'Ollama (Local, $0, offline)', provider: 'ollama', defaultModel: 'qwen3:8b', requiresKey: false },
  { id: '2', label: 'LM Studio (Local, $0, offline)', provider: 'lmstudio', defaultModel: 'local-model', requiresKey: false },
  { id: '3', label: 'OpenRouter Free Tier ($0 cloud)', provider: 'openrouter', defaultModel: 'openrouter/free', requiresKey: true, keyUrl: 'https://openrouter.ai/keys' },
  { id: '4', label: 'Groq Free Tier (Fast Llama 3.3 70B)', provider: 'groq', defaultModel: 'llama-3.3-70b-versatile', requiresKey: true, keyUrl: 'https://console.groq.com/keys' },
  { id: '5', label: 'Cerebras Free Tier (Ultra-fast Llama 3.3 70B)', provider: 'cerebras', defaultModel: 'llama-3.3-70b', requiresKey: true, keyUrl: 'https://cloud.cerebras.ai' },
  { id: '6', label: 'Google Gemini', provider: 'gemini', defaultModel: 'gemini-3.5-flash', requiresKey: true, keyUrl: 'https://aistudio.google.com/apikey' },
  { id: '7', label: 'OpenAI', provider: 'openai', defaultModel: 'gpt-5-mini-2025-08-07', requiresKey: true, keyUrl: 'https://platform.openai.com/api-keys' },
  { id: '8', label: 'Anthropic Claude', provider: 'anthropic', defaultModel: 'claude-fable-5-2', requiresKey: true, keyUrl: 'https://console.anthropic.com' }
];

const CLOUD_PROVIDERS = ['openrouter', 'groq', 'cerebras', 'gemini', 'openai', 'anthropic', 'deepseek', 'mistral', 'sambanova', 'github'];

export async function probeLocalRuntimes(timeoutMs = 1500): Promise<LocalRuntimeProbe> {
  const probeOllama = async () => {
    try {
      const host = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
      const res = await fetch(`${host.replace(/\/$/, '')}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return { available: false, models: [] };
      const data = await res.json();
      const models = Array.isArray(data?.models) ? data.models.map((m: any) => String(m?.name || '')).filter(Boolean) : [];
      return { available: true, models };
    } catch {
      return { available: false, models: [] };
    }
  };

  const probeLmStudio = async () => {
    try {
      const base = process.env.LMSTUDIO_BASE_URL || 'http://127.0.0.1:1234/v1';
      const res = await fetch(`${base.replace(/\/$/, '')}/models`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return { available: false, models: [] };
      const data = await res.json();
      const models = Array.isArray(data?.data) ? data.data.map((m: any) => String(m?.id || '')).filter(Boolean) : [];
      return { available: true, models };
    } catch {
      return { available: false, models: [] };
    }
  };

  const [ollama, lmstudio] = await Promise.all([probeOllama(), probeLmStudio()]);
  return { ollama, lmstudio };
}

export function detectConfiguredCloudProviders(config: Record<string, any> = {}): string[] {
  return CLOUD_PROVIDERS.filter((p) => resolveProviderApiKeys(p, config).length > 0);
}

export function getDefaultGlobalConfigPath(): string {
  return process.env.OM_CONFIG_PATH || path.join(os.homedir(), '.omega', 'config.json');
}

export function needsFirstRunOnboarding(options: {
  globalConfigPath?: string;
  config?: Record<string, any>;
  hasExplicitProviderFlag?: boolean;
  isTTY?: boolean;
} = {}): boolean {
  if (options.hasExplicitProviderFlag) return false;
  if (options.isTTY === false) return false;
  if (process.env.OMEGA_SKIP_ONBOARDING === '1' || process.env.CI === 'true') return false;
  if (process.env.OM_PROVIDER && process.env.OM_PROVIDER.trim()) return false;
  const cfgPath = options.globalConfigPath || getDefaultGlobalConfigPath();
  if (fs.existsSync(cfgPath)) return false;
  if (detectConfiguredCloudProviders(options.config).length > 0) return false;
  return true;
}

export interface OnboardingResult {
  provider: string;
  model: string;
  savedToVault: boolean;
  configPath: string;
}

export async function runOnboardingWizard(options: {
  globalConfigPath?: string;
  keyVaultPath?: string;
  keyVaultPassphrase?: string;
  probe?: () => Promise<LocalRuntimeProbe>;
  ask?: (question: string) => Promise<string>;
  log?: (msg: string) => void;
} = {}): Promise<OnboardingResult> {
  const globalConfigPath = options.globalConfigPath || getDefaultGlobalConfigPath();
  const logFn = options.log || console.log;
  let rl: readline.Interface | null = null;
  const askFn = options.ask || (async (q: string) => {
    if (!rl) rl = readline.createInterface({ input, output });
    return rl.question(q);
  });

  try {
    logFn('\nOMega First-Run Setup');
    logFn('Detecting local runtimes and existing credentials...');
    const local = await (options.probe ? options.probe() : probeLocalRuntimes());
    const configuredCloud = detectConfiguredCloudProviders({
      ...(options.keyVaultPath ? { keyVaultPath: options.keyVaultPath } : {}),
      ...(options.keyVaultPassphrase ? { keyVaultPassphrase: options.keyVaultPassphrase } : {})
    });

    if (local.ollama.available) {
      logFn(`  ✓ Ollama detected (${local.ollama.models.length} model(s): ${local.ollama.models.slice(0, 3).join(', ') || 'none pulled yet'})`);
    }
    if (local.lmstudio.available) {
      logFn(`  ✓ LM Studio detected (${local.lmstudio.models.length} model(s))`);
    }
    if (configuredCloud.length > 0) {
      logFn(`  ✓ API keys detected for: ${configuredCloud.join(', ')}`);
    }

    logFn('\nChoose your default provider:');
    for (const c of ONBOARDING_CHOICES) {
      const badge =
        (c.provider === 'ollama' && local.ollama.available) ||
        (c.provider === 'lmstudio' && local.lmstudio.available) ||
        configuredCloud.includes(c.provider)
          ? ' [detected]'
          : '';
      logFn(`  ${c.id}) ${c.label}${badge}`);
    }

    const defaultId = local.ollama.available ? '1' : local.lmstudio.available ? '2' : '3';
    const rawPick = (await askFn(`\nSelect [1-${ONBOARDING_CHOICES.length}] (default ${defaultId}): `)).trim() || defaultId;
    const chosen = ONBOARDING_CHOICES.find((c) => c.id === rawPick || c.provider === rawPick.toLowerCase()) || ONBOARDING_CHOICES[Number(defaultId) - 1];

    let defaultModel = chosen.defaultModel;
    if (chosen.provider === 'ollama' && local.ollama.models.length > 0) {
      defaultModel = local.ollama.models[0];
    } else if (chosen.provider === 'lmstudio' && local.lmstudio.models.length > 0) {
      defaultModel = local.lmstudio.models[0];
    }

    const rawModel = (await askFn(`Model name (default ${defaultModel}): `)).trim();
    const model = rawModel || defaultModel;

    let savedToVault = false;
    if (chosen.requiresKey && !configuredCloud.includes(chosen.provider)) {
      if (chosen.keyUrl) {
        logFn(`Get an API key at: ${chosen.keyUrl}`);
      }
      const rawKey = (await askFn(`Paste your ${chosen.provider} API key (stored encrypted, or press Enter to skip): `)).trim();
      if (rawKey) {
        const vault = new EncryptedKeyVault({
          ...(options.keyVaultPath ? { filePath: options.keyVaultPath } : {}),
          ...(options.keyVaultPassphrase ? { passphrase: options.keyVaultPassphrase } : {})
        });
        try { vault.load(); } catch { /* fresh vault */ }
        vault.setKeys(chosen.provider, rawKey.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean));
        vault.save();
        clearKeyVaultCache();
        savedToVault = true;
        logFn(`  ✓ Saved encrypted key for '${chosen.provider}' in ${vault.filePath}`);
      }
    }

    let existingCfg: Record<string, any> = {};
    if (fs.existsSync(globalConfigPath)) {
      try {
        existingCfg = JSON.parse(fs.readFileSync(globalConfigPath, 'utf8'));
      } catch {
        existingCfg = {};
      }
    }
    const merged = {
      ...existingCfg,
      provider: chosen.provider,
      model
    };
    fs.mkdirSync(path.dirname(globalConfigPath), { recursive: true });
    fs.writeFileSync(globalConfigPath, JSON.stringify(merged, null, 2) + '\n', 'utf8');
    logFn(`  ✓ Saved default provider (${chosen.provider}/${model}) to ${globalConfigPath}\n`);

    return {
      provider: chosen.provider,
      model,
      savedToVault,
      configPath: globalConfigPath
    };
  } finally {
    if (rl) (rl as readline.Interface).close();
  }
}
