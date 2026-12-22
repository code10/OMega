import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import { readJsonBody, sendJson } from '../httpUtils.js';
import { saveConfigPatch } from '../../config.js';
import { collectDeviceSpecs } from '../../deviceSpecs.js';
import {
  getHuggingFaceToken,
  parseHuggingFaceModelRef,
  pullHuggingFaceModel
} from '../../huggingface.js';
import {
  buildLocalRecommendationReport,
  inspectHuggingFaceRepoForHardware
} from '../../modelAdvisor.js';
import { ModelService } from '../../modelService.js';
import {
  PROVIDER_CATALOG,
  canonicalizeProviderName,
  resolveProviderApiKeys
} from '../../providers/index.js';

export interface ConfigRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  pathname: string;
  url: URL;
  agent: any;
  sessionManager: any;
  persistConfig: boolean;
}

/**
 * Handle /api/provider, /api/models, and /api/system-prompt routes.
 */
export async function handleConfigRoutes(ctx: ConfigRouteContext): Promise<boolean> {
  const { req, res, pathname, url, agent, sessionManager, persistConfig } = ctx;

  // POST /api/provider (Switch provider/model dynamically)
  if (pathname === '/api/provider' && req.method === 'POST') {
    const data: Record<string, any> | null = await readJsonBody(req, res);
    if (!data) return true;
    const { provider, model } = data;
    if (!provider || typeof provider !== 'string') {
      sendJson(res, 400, { error: 'provider is required' });
      return true;
    }
    try {
      const targetSessionId = typeof data.sessionId === 'string' && data.sessionId.trim()
        ? data.sessionId.trim()
        : undefined;
      sessionManager.setProvider(provider, model, targetSessionId);
      const activeAgent = sessionManager.getAgent(targetSessionId);
      const isDirectLocal = activeAgent.config.provider === 'local';
      if (isDirectLocal && activeAgent.config.model && activeAgent.config.model !== 'auto') {
        activeAgent.config.providers = {
          ...activeAgent.config.providers,
          local: {
            ...activeAgent.config.providers?.local,
            model: activeAgent.config.model
          }
        };
      }
      if (persistConfig) {
        agent._ignoreWatchUntil = Date.now() + 1500;
        const patch: Record<string, any> = {
          provider: activeAgent.config.provider,
          model: activeAgent.config.model
        };
        if (isDirectLocal && activeAgent.config.model && activeAgent.config.model !== 'auto') {
          patch.providers = {
            ...activeAgent.config.providers,
            local: {
              ...activeAgent.config.providers?.local,
              model: activeAgent.config.model
            }
          };
        }
        saveConfigPatch(patch, agent.config.rootDir);
      }
      if (
        isDirectLocal &&
        sessionManager.locks.size === 0 &&
        typeof (activeAgent.provider as any)?.warmup === 'function'
      ) {
        (activeAgent.provider as any).warmup()
          .then((warmedId?: string) => {
            if (warmedId) console.log(`[OMega Local] Model '${warmedId}' ready in memory.`);
          })
          .catch(() => {});
      }
      sendJson(res, 200, {
        success: true,
        name: 'OMega',
        provider: activeAgent.config.provider,
        model: activeAgent.config.model,
        target: activeAgent._getTarget(),
        skillsCount: Array.isArray(activeAgent.skills?.list?.()) ? activeAgent.skills.list().length : undefined,
        sessionId: activeAgent.sessionId,
        memoryDir: activeAgent.config.memoryDir,
        workspaceDir: activeAgent.config.workspaceDir,
        contextUsage: typeof activeAgent.getContextUsage === 'function' ? activeAgent.getContextUsage() : undefined
      });
    } catch (err: any) {
      sendJson(res, 400, { error: err.message });
    }
    return true;
  }

  // POST /api/models/pull (One-click pull & launch a Hugging Face model locally or switch to HF Cloud Router)
  if (pathname === '/api/models/pull' && req.method === 'POST') {
    const data: Record<string, any> | null = await readJsonBody(req, res);
    if (!data) return true;

    const repoInput = typeof data.repo === 'string' ? data.repo.trim() : '';
    const ref = parseHuggingFaceModelRef(repoInput, { allowBareRepoId: true });
    if (!ref) {
      sendJson(res, 400, {
        success: false,
        error: "Invalid Hugging Face repository. Expected 'owner/model' or 'hf:owner/model'."
      });
      return true;
    }

    const mode = data.mode === 'cloud' ? 'cloud' : 'local';
    const activate = data.activate !== false;
    const force = data.force === true;
    const targetSessionId =
      typeof data.sessionId === 'string' && data.sessionId.trim() ? data.sessionId.trim() : undefined;

    try {
      if (mode === 'cloud') {
        if (!getHuggingFaceToken()) {
          sendJson(res, 400, {
            success: false,
            error: 'HF_TOKEN is required to run via Hugging Face Cloud Router. Set HF_TOKEN in Settings or .env.'
          });
          return true;
        }
        sessionManager.setProvider('huggingface', ref.repoId, targetSessionId);
        const activeAgent = sessionManager.getAgent(targetSessionId);
        if (persistConfig) {
          agent._ignoreWatchUntil = Date.now() + 1500;
          saveConfigPatch({ provider: activeAgent.config.provider, model: activeAgent.config.model }, agent.config.rootDir);
        }
        sendJson(res, 200, {
          success: true,
          mode: 'cloud',
          repoId: ref.repoId,
          activated: true,
          name: 'OMega',
          provider: activeAgent.config.provider,
          model: activeAgent.config.model,
          target: activeAgent._getTarget(),
          sessionId: activeAgent.sessionId
        });
        return true;
      }

      const pulled = await pullHuggingFaceModel(ref.repoId, { force });
      let activeAgent = sessionManager.getAgent(targetSessionId);
      if (activate) {
        sessionManager.setProvider('local', pulled.id, targetSessionId);
        activeAgent = sessionManager.getAgent(targetSessionId);
        activeAgent.config.providers = {
          ...activeAgent.config.providers,
          local: {
            ...activeAgent.config.providers?.local,
            model: pulled.id
          }
        };
        if (persistConfig) {
          agent._ignoreWatchUntil = Date.now() + 1500;
          const patch: Record<string, any> = {
            provider: activeAgent.config.provider,
            model: activeAgent.config.model,
            providers: {
              ...activeAgent.config.providers,
              local: {
                ...activeAgent.config.providers?.local,
                model: pulled.id
              }
            }
          };
          saveConfigPatch(patch, agent.config.rootDir);
        }
        if (sessionManager.locks.size === 0 && typeof (activeAgent.provider as any)?.warmup === 'function') {
          (activeAgent.provider as any).warmup().catch(() => {});
        }
      }

      sendJson(res, 200, {
        success: true,
        mode: 'local',
        id: pulled.id,
        repoId: pulled.repoId,
        dir: pulled.dir,
        reusedExisting: pulled.reusedExisting,
        downloadedCount: pulled.downloadedFiles.length,
        skippedCount: pulled.skippedFiles.length,
        activated: activate,
        name: 'OMega',
        provider: activeAgent.config.provider,
        model: activeAgent.config.model,
        target: activeAgent._getTarget(),
        sessionId: activeAgent.sessionId
      });
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: err?.message || 'Failed to pull Hugging Face model' });
    }
    return true;
  }

  // GET /api/models/recommend (Hardware-aware local model recommendations or HF repo file fit check)
  if (pathname === '/api/models/recommend' && req.method === 'GET') {
    try {
      const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
      const repoParam = (url.searchParams.get('repo') || '').trim();
      const hardware = await ModelService.getHardwareProfile({ refresh });

      if (repoParam) {
        const result = await inspectHuggingFaceRepoForHardware(repoParam, hardware);
        sendJson(res, 200, { success: true, mode: 'repo', ...result });
      } else {
        const report = buildLocalRecommendationReport(hardware);
        sendJson(res, 200, { success: true, mode: 'machine', ...report });
      }
    } catch (err: any) {
      const status = /Invalid Hugging Face|HTTP 404/i.test(String(err?.message || '')) ? 400 : 500;
      sendJson(res, status, { success: false, error: err?.message || 'Failed to build recommendation' });
    }
    return true;
  }

  // GET /api/models (List available models via ModelService.ListModels)
  if (pathname === '/api/models' && req.method === 'GET') {
    try {
      const providerParam = url.searchParams.get('provider');
      const scopeParam = url.searchParams.get('scope'); // 'cloud' | 'local' | 'all'
      const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
      const includeTight = url.searchParams.get('includeTight') === '1' || url.searchParams.get('includeTight') === 'true';
      const includeUnsupported = url.searchParams.get('includeUnsupported') === '1' || url.searchParams.get('includeUnsupported') === 'true';
      const targetProvider = providerParam || 'all';
      const [models, hardware] = await Promise.all([
        agent.listModels(targetProvider, { scope: scopeParam, refresh, includeTight, includeUnsupported }),
        ModelService.getHardwareProfile({ refresh })
      ]);

      sendJson(res, 200, {
        success: true,
        provider: agent.config.provider,
        model: agent.config.model,
        target: agent._getTarget(),
        hardware,
        count: models.length,
        models
      });
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  // /api/system-prompt (GET & POST)
  if (pathname === '/api/system-prompt' && (req.method === 'GET' || req.method === 'POST')) {
    const systemPromptsFile = path.join(agent.config.memoryDir || './memory', 'system_prompts.json');

    const readSavedPrompts = (): Array<{ id: string; prompt: string; updatedAt: string }> => {
      try {
        if (!fs.existsSync(systemPromptsFile)) return [];
        const parsed = JSON.parse(fs.readFileSync(systemPromptsFile, 'utf8'));
        return Array.isArray(parsed.savedPrompts) ? parsed.savedPrompts : [];
      } catch (_) {
        return [];
      }
    };

    const persistSystemPrompt = (promptText: string) => {
      try {
        const dir = path.dirname(systemPromptsFile);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const existing = readSavedPrompts().filter((p) => p.prompt !== promptText);
        const entry = {
          id: `prompt_${Date.now()}`,
          prompt: promptText,
          updatedAt: new Date().toISOString()
        };
        const savedPrompts = [entry, ...existing].slice(0, 50);
        fs.writeFileSync(
          systemPromptsFile,
          JSON.stringify({ activePrompt: promptText, savedPrompts }, null, 2),
          'utf8'
        );
        return savedPrompts;
      } catch (_) {
        return [];
      }
    };

    if (req.method === 'GET') {
      sendJson(res, 200, {
        success: true,
        systemPrompt: agent.config.systemPrompt,
        temperature: agent.config.temperature ?? 0.2,
        effort: agent.config.effort ?? 'medium',
        maxSteps: agent.config.maxSteps ?? 50,
        savedPrompts: readSavedPrompts(),
        savedTo: systemPromptsFile
      });
      return true;
    }

    // POST /api/system-prompt
    const data: Record<string, any> | null = await readJsonBody(req, res);
    if (!data) return true;
    const { systemPrompt, temperature, effort, maxSteps } = data;

    let parsedTemp: number | undefined;
    if (temperature !== undefined) {
      parsedTemp = typeof temperature === 'number' ? temperature : parseFloat(String(temperature));
      if (!Number.isFinite(parsedTemp) || parsedTemp < 0 || parsedTemp > 2) {
        sendJson(res, 400, {
          success: false,
          error: 'temperature must be a finite number between 0 and 2'
        });
        return true;
      }
    }

    let parsedEffort: 'low' | 'medium' | 'high' | undefined;
    if (effort !== undefined) {
      const normalized = String(effort).toLowerCase().trim();
      if (normalized !== 'low' && normalized !== 'medium' && normalized !== 'high') {
        sendJson(res, 400, {
          success: false,
          error: 'effort must be one of: low, medium, high'
        });
        return true;
      }
      parsedEffort = normalized;
    }

    let parsedMaxSteps: number | undefined;
    if (maxSteps !== undefined) {
      const num = typeof maxSteps === 'number' ? maxSteps : parseInt(String(maxSteps), 10);
      if (!Number.isFinite(num) || num < 0 || !Number.isInteger(num)) {
        sendJson(res, 400, {
          success: false,
          error: 'maxSteps must be a non-negative integer (0 for unlimited)'
        });
        return true;
      }
      parsedMaxSteps = num;
    }

    let savedPrompts = readSavedPrompts();
    const configPatch: { systemPrompt?: string; temperature?: number; effort?: 'low' | 'medium' | 'high'; maxSteps?: number } = {};

    if (systemPrompt !== undefined) {
      agent.config.systemPrompt = String(systemPrompt);
      savedPrompts = persistSystemPrompt(agent.config.systemPrompt);
      configPatch.systemPrompt = agent.config.systemPrompt;
    }
    if (parsedTemp !== undefined) {
      agent.config.temperature = parsedTemp;
      configPatch.temperature = parsedTemp;
    }
    if (parsedEffort !== undefined) {
      agent.config.effort = parsedEffort;
      configPatch.effort = parsedEffort;
    }
    if (parsedMaxSteps !== undefined) {
      agent.config.maxSteps = parsedMaxSteps;
      configPatch.maxSteps = parsedMaxSteps;
    }

    if (persistConfig && Object.keys(configPatch).length > 0) {
      agent._ignoreWatchUntil = Date.now() + 1500;
      saveConfigPatch(configPatch, agent.config.rootDir);
    }

    sendJson(res, 200, {
      success: true,
      systemPrompt: agent.config.systemPrompt,
      temperature: agent.config.temperature ?? 0.2,
      effort: agent.config.effort ?? 'medium',
      maxSteps: agent.config.maxSteps ?? 50,
      savedPrompts,
      savedTo: systemPromptsFile
    });
    return true;
  }

  // GET /api/routing (Routing config, fallback chain readiness, and masked provider key status)
  if (pathname === '/api/routing' && req.method === 'GET') {
    const routingCfg = agent.router?.routingConfig || agent.config.routing || {};
    const providersCfg: Record<string, any> = agent.config.providers || {};
    const localProviders = new Set(['mock', 'ollama', 'lmstudio', 'vllm', 'local']);

    const maskSecret = (val?: string) => {
      if (!val) return '';
      if (val.length <= 6) return '••••';
      return `••••${val.slice(-4)}`;
    };

    const getProviderKeyEnv = (provName: string): string | null => {
      const canonical = canonicalizeProviderName(provName) || provName.toLowerCase();
      if (providersCfg[canonical]?.apiKeyEnv) return String(providersCfg[canonical].apiKeyEnv);
      if (providersCfg[provName.toLowerCase()]?.apiKeyEnv) return String(providersCfg[provName.toLowerCase()].apiKeyEnv);
      const cat = PROVIDER_CATALOG[canonical];
      return cat?.envVar || null;
    };

    const rawChain: Array<{ provider: string; model: string }> = Array.isArray(routingCfg.fallbackChain)
      ? routingCfg.fallbackChain
      : [];

    const fallbackChain = rawChain.map((entry) => {
      const prov = canonicalizeProviderName(entry.provider) || String(entry.provider || '').toLowerCase();
      const cat = PROVIDER_CATALOG[prov];
      const isLocal = Boolean(cat?.isLocal || localProviders.has(prov));
      const envName = getProviderKeyEnv(prov);
      const resolvedKeys = isLocal ? [] : resolveProviderApiKeys(prov, agent.config, entry);
      const hasKey = isLocal || prov === 'openai-compatible' ? true : resolvedKeys.length > 0;
      return {
        provider: entry.provider,
        model: entry.model,
        isLocal,
        ready: isLocal || hasKey,
        reason: isLocal ? 'Local' : (hasKey ? 'Ready' : `Missing ${envName || 'API key'}`)
      };
    });

    const providerNames = Array.from(
      new Set([
        'gemini',
        'openai',
        'anthropic',
        'local',
        'ollama',
        'vllm',
        ...Object.keys(PROVIDER_CATALOG).filter((k) => k !== 'mock'),
        ...Object.keys(providersCfg)
      ])
    );
    const providers = providerNames.map((id) => {
      const canonical = canonicalizeProviderName(id) || id.toLowerCase();
      const cfg = providersCfg[id] || providersCfg[canonical] || {};
      const cat = PROVIDER_CATALOG[canonical];
      const isLocal = Boolean(cat?.isLocal || localProviders.has(canonical));
      const apiKeyEnv = getProviderKeyEnv(id);
      const resolvedKeys = isLocal ? [] : resolveProviderApiKeys(canonical, agent.config);
      const rawKey = resolvedKeys[0] || (apiKeyEnv ? (process.env[apiKeyEnv] || '').trim() : '');
      return {
        id,
        model: cfg.model || cat?.defaultModel || null,
        baseUrl: cfg.baseUrl || null,
        isLocal,
        apiKeyEnv,
        hasKey: isLocal || canonical === 'openai-compatible' ? true : Boolean(rawKey),
        maskedKey: rawKey ? maskSecret(rawKey) : ''
      };
    });

    const toolCompCfg = agent.config.toolCompression;
    const toolCompressionEnabled =
      toolCompCfg === false ? false : (typeof toolCompCfg === 'object' && toolCompCfg !== null ? toolCompCfg.enabled !== false : true);

    sendJson(res, 200, {
      success: true,
      enabled: routingCfg.enabled !== false,
      privacyMode: routingCfg.privacyMode || 'local_only',
      strategy: routingCfg.strategy || 'priority',
      sessionStickiness: Boolean(routingCfg.sessionStickiness),
      outputStyle: agent.config.outputStyle || 'default',
      toolCompression: toolCompressionEnabled,
      contextBudget: agent.config.contextBudget || {},
      maxRetries: Number.isFinite(routingCfg.maxRetries) ? routingCfg.maxRetries : 1,
      autoHandoffOnContextLimit: routingCfg.autoHandoffOnContextLimit !== false,
      activeProvider: agent.config.provider,
      activeModel: agent.config.model,
      target: agent._getTarget(),
      stats: agent.router?.getStats() || {},
      fallbackChain,
      providers
    });
    return true;
  }

  // POST /api/routing (Update routing strategy, stickiness, outputStyle, toolCompression, contextBudget, retries)
  if (pathname === '/api/routing' && req.method === 'POST') {
    const data: Record<string, any> | null = await readJsonBody(req, res);
    if (!data) return true;

    const VALID_STRATEGIES = new Set([
      'priority', 'latency', 'round_robin', 'round-robin',
      'fill_first', 'fill-first', 'cost_optimized', 'cost-optimized',
      'context_optimized', 'context-optimized', 'quota_weighted', 'quota-weighted', 'lkgp'
    ]);
    const VALID_STYLES = new Set(['default', 'terse', 'less-code', 'action-first']);
    const VALID_PRIVACY_MODES = new Set(['local_only', 'cloud_cost_saver', 'hybrid_opt_in']);

    const currentRouting = { ...agent.config.routing };
    const configPatch: Record<string, any> = {};

    if (typeof data.enabled === 'boolean') {
      currentRouting.enabled = data.enabled;
      if (agent.router?.routingConfig) agent.router.routingConfig.enabled = data.enabled;
    }
    if (typeof data.privacyMode === 'string') {
      const canonical = data.privacyMode.trim().toLowerCase().replace(/-/g, '_');
      if (!VALID_PRIVACY_MODES.has(canonical)) {
        sendJson(res, 400, { success: false, error: `Invalid privacyMode '${data.privacyMode}'. Use: local_only, cloud_cost_saver, hybrid_opt_in` });
        return true;
      }
      currentRouting.privacyMode = canonical;
      if (agent.router?.routingConfig) agent.router.routingConfig.privacyMode = canonical;
    }
    if (typeof data.strategy === 'string') {
      const normalized = data.strategy.trim().toLowerCase();
      if (!VALID_STRATEGIES.has(normalized)) {
        sendJson(res, 400, { success: false, error: `Invalid strategy '${data.strategy}'` });
        return true;
      }
      const canonical = normalized.replace(/-/g, '_');
      currentRouting.strategy = canonical;
      if (agent.router?.routingConfig) agent.router.routingConfig.strategy = canonical;
    }
    if (typeof data.sessionStickiness === 'boolean') {
      currentRouting.sessionStickiness = data.sessionStickiness;
      if (agent.router?.routingConfig) agent.router.routingConfig.sessionStickiness = data.sessionStickiness;
    }
    if (data.maxRetries !== undefined) {
      const retries = Number(data.maxRetries);
      if (!Number.isInteger(retries) || retries < 0 || retries > 5) {
        sendJson(res, 400, { success: false, error: 'maxRetries must be an integer between 0 and 5' });
        return true;
      }
      currentRouting.maxRetries = retries;
      if (agent.router?.routingConfig) agent.router.routingConfig.maxRetries = retries;
    }
    if (typeof data.autoHandoffOnContextLimit === 'boolean') {
      currentRouting.autoHandoffOnContextLimit = data.autoHandoffOnContextLimit;
      if (agent.router?.routingConfig) {
        agent.router.routingConfig.autoHandoffOnContextLimit = data.autoHandoffOnContextLimit;
      }
    }
    if (typeof data.outputStyle === 'string') {
      const style = data.outputStyle.trim().toLowerCase();
      if (!VALID_STYLES.has(style)) {
        sendJson(res, 400, { success: false, error: `Invalid outputStyle '${data.outputStyle}'. Use: default, terse, less-code, action-first` });
        return true;
      }
      agent.config.outputStyle = style;
      configPatch.outputStyle = style;
    }
    if (typeof data.toolCompression === 'boolean') {
      const prev = typeof agent.config.toolCompression === 'object' && agent.config.toolCompression !== null
        ? agent.config.toolCompression
        : {};
      agent.config.toolCompression = { ...prev, enabled: data.toolCompression };
      configPatch.toolCompression = agent.config.toolCompression;
    } else if (data.toolCompression && typeof data.toolCompression === 'object') {
      agent.config.toolCompression = {
        ...(typeof agent.config.toolCompression === 'object' && agent.config.toolCompression !== null ? agent.config.toolCompression : {}),
        ...data.toolCompression
      };
      configPatch.toolCompression = agent.config.toolCompression;
    }
    if (data.contextBudget && typeof data.contextBudget === 'object') {
      agent.config.contextBudget = { ...agent.config.contextBudget, ...data.contextBudget };
      configPatch.contextBudget = agent.config.contextBudget;
    }

    agent.config.routing = currentRouting;
    configPatch.routing = currentRouting;
    if (persistConfig) {
      agent._ignoreWatchUntil = Date.now() + 1500;
      saveConfigPatch(configPatch, agent.config.rootDir);
    }

    const tcVal = agent.config.toolCompression;
    const tcEnabled = tcVal === false ? false : (typeof tcVal === 'object' && tcVal !== null ? tcVal.enabled !== false : true);

    sendJson(res, 200, {
      success: true,
      enabled: currentRouting.enabled !== false,
      privacyMode: currentRouting.privacyMode || 'local_only',
      strategy: currentRouting.strategy || 'priority',
      sessionStickiness: Boolean(currentRouting.sessionStickiness),
      outputStyle: agent.config.outputStyle || 'default',
      toolCompression: tcEnabled,
      contextBudget: agent.config.contextBudget || {},
      maxRetries: currentRouting.maxRetries ?? 1,
      autoHandoffOnContextLimit: currentRouting.autoHandoffOnContextLimit !== false
    });
    return true;
  }

  // POST /api/providers/keys (Update or clear a known provider API key in process.env and .env)
  if (pathname === '/api/providers/keys' && req.method === 'POST') {
    const data: Record<string, any> | null = await readJsonBody(req, res);
    if (!data) return true;

    const envName = typeof data.apiKeyEnv === 'string' ? data.apiKeyEnv.trim() : '';
    const rawApiKey = typeof data.apiKey === 'string' ? data.apiKey : '';
    if (/[\r\n\0]/.test(rawApiKey)) {
      sendJson(res, 400, { success: false, error: 'Invalid apiKey: newline and null characters are not allowed' });
      return true;
    }
    const apiKey = rawApiKey.trim();

    const allowedEnvVars = new Set<string>(['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']);
    const providersCfg: Record<string, any> = agent.config.providers || {};
    for (const cfg of Object.values(providersCfg)) {
      if (cfg && typeof cfg.apiKeyEnv === 'string' && cfg.apiKeyEnv.trim()) {
        allowedEnvVars.add(cfg.apiKeyEnv.trim());
      }
    }

    if (!envName || !allowedEnvVars.has(envName)) {
      sendJson(res, 400, { success: false, error: 'Unsupported or missing apiKeyEnv' });
      return true;
    }

    if (apiKey) {
      process.env[envName] = apiKey;
    } else {
      delete process.env[envName];
    }

    const rootDir = agent.config.rootDir || process.cwd();
    const envPath = path.join(rootDir, '.env');
    try {
      const envMap = new Map<string, string>();
      const comments: string[] = [];
      if (fs.existsSync(envPath)) {
        for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
          const trimmed = rawLine.trim();
          if (!trimmed || trimmed.startsWith('#')) {
            if (trimmed) comments.push(rawLine);
            continue;
          }
          const eqIdx = rawLine.indexOf('=');
          if (eqIdx > 0) {
            const k = rawLine.slice(0, eqIdx).trim();
            const v = rawLine.slice(eqIdx + 1).replace(/[\r\n\0]/g, '');
            if (k) envMap.set(k, v);
          }
        }
      }
      if (apiKey) {
        envMap.set(envName, apiKey);
      } else {
        envMap.delete(envName);
      }
      const serialized = [
        ...comments,
        ...Array.from(envMap.entries()).map(([k, v]) => `${k}=${v}`)
      ].join('\n');
      fs.writeFileSync(envPath, serialized ? `${serialized}\n` : '', 'utf8');
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: `Updated runtime env, but failed to write .env: ${err.message}` });
      return true;
    }

    sendJson(res, 200, {
      success: true,
      apiKeyEnv: envName,
      hasKey: Boolean(apiKey)
    });
    return true;
  }

  // GET / POST /api/permissions (Granular machine-control permissions & explicit approval settings)
  if (pathname === '/api/permissions' && (req.method === 'GET' || req.method === 'POST')) {
    const buildPermissionsSnapshot = () => {
      const sec = agent.config.security || {};
      const sandbox = sec.sandbox || {};
      const sandboxMode = ['off', 'auto', 'os', 'container'].includes(String(sandbox.mode || '').toLowerCase())
        ? String(sandbox.mode).toLowerCase()
        : 'off';
      const fullMachineAccess = Boolean(sec.allowAllCommands && sec.allowExternalPaths && sec.allowPrivateNetwork);
      return {
        fullMachineAccess,
        allowAllCommands: Boolean(sec.allowAllCommands),
        allowExternalPaths: Boolean(sec.allowExternalPaths),
        allowPrivateNetwork: Boolean(sec.allowPrivateNetwork),
        allowSelfModification: Boolean(sec.allowSelfModification),
        requireConfirmationForShell: sec.requireConfirmationForShell !== false,
        sandboxMode,
        sandboxStrict: Boolean(sandbox.strict),
        requireConfirmationForTools: Array.isArray(sec.requireConfirmationForTools) ? sec.requireConfirmationForTools : ['exec_command', 'http_request'],
        allowedPaths: Array.isArray(sec.allowedPaths) ? sec.allowedPaths : [],
        allowedCommands: Array.isArray(sec.allowedCommands) ? sec.allowedCommands : []
      };
    };

    if (req.method === 'GET') {
      sendJson(res, 200, { success: true, permissions: buildPermissionsSnapshot() });
      return true;
    }

    const data: Record<string, any> | null = await readJsonBody(req, res);
    if (!data) return true;
    const sec: Record<string, any> = { ...agent.config.security };

    if (data.preset === 'full_machine' || data.fullMachineAccess === true) {
      sec.allowAllCommands = true;
      sec.allowExternalPaths = true;
      sec.allowPrivateNetwork = true;
      if (typeof data.requireConfirmationForShell !== 'boolean') {
        sec.requireConfirmationForShell = true;
      }
    } else if (data.preset === 'workspace_safe' || data.fullMachineAccess === false) {
      sec.allowAllCommands = false;
      sec.allowExternalPaths = false;
      sec.allowPrivateNetwork = false;
      sec.allowSelfModification = false;
      sec.requireConfirmationForShell = true;
    }

    const boolKeys = [
      'allowAllCommands',
      'allowExternalPaths',
      'allowPrivateNetwork',
      'allowSelfModification',
      'requireConfirmationForShell'
    ] as const;
    for (const key of boolKeys) {
      if (typeof data[key] === 'boolean') {
        sec[key] = data[key];
      }
    }

    if (Array.isArray(data.requireConfirmationForTools)) {
      sec.requireConfirmationForTools = data.requireConfirmationForTools.map(String);
    }
    if (Array.isArray(data.allowedPaths)) {
      sec.allowedPaths = data.allowedPaths.map(String).filter(Boolean);
    }
    if (Array.isArray(data.allowedCommands)) {
      sec.allowedCommands = data.allowedCommands.map(String).filter(Boolean);
    }

    if (data.sandboxMode !== undefined || typeof data.sandboxStrict === 'boolean') {
      const nextSandbox: Record<string, any> = { ...sec.sandbox };
      if (data.sandboxMode !== undefined) {
        const mode = String(data.sandboxMode).toLowerCase().trim();
        if (!['off', 'auto', 'os', 'container'].includes(mode)) {
          sendJson(res, 400, {
            success: false,
            error: 'sandboxMode must be one of: off, auto, os, container'
          });
          return true;
        }
        nextSandbox.mode = mode;
      }
      if (typeof data.sandboxStrict === 'boolean') {
        nextSandbox.strict = data.sandboxStrict;
      }
      sec.sandbox = nextSandbox;
    }

    agent.config.security = sec;
    if (persistConfig) {
      agent._ignoreWatchUntil = Date.now() + 1500;
      saveConfigPatch({ security: sec }, agent.config.rootDir);
    }

    sendJson(res, 200, { success: true, permissions: buildPermissionsSnapshot() });
    return true;
  }

  // GET /api/device-specs (Hardware CPU/GPU/NPU/VRAM/RAM + Core Engine & Laya specs)
  if (pathname === '/api/device-specs' && req.method === 'GET') {
    try {
      const specs = await collectDeviceSpecs(agent);
      sendJson(res, 200, { success: true, ...specs });
    } catch (err: any) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  return false;
}
