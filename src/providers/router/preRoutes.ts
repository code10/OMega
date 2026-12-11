import type { DeviceSpecsSnapshot } from '../../deviceSpecs.js';
import type { OMSystemOne } from '../../systemOne.js';
import type { SessionBudgetLedger } from './budgetLedger.js';
import type { ExecutionPhase, RouterProviderLike, RouterResolvedConfig, RouterStats } from '../router.js';
import { classifyComplexity, isLocalProvider } from './classifiers.js';

export interface PreRouteHost {
  config: Record<string, any>;
  routingConfig: RouterResolvedConfig;
  stats: RouterStats;
  budgetLedger: SessionBudgetLedger;
  systemOne: OMSystemOne | null;
  providerFactory: (cfg: Record<string, any>) => RouterProviderLike;
  onEvent: (event: string, payload: Record<string, unknown>) => void;
  canUseCandidate: (candidate: Record<string, any>) => boolean;
  getOrCreateProvider: (target: Record<string, any>) => any;
  resolvePhaseTarget: (phase?: ExecutionPhase) => {
    provider: string;
    model: string;
    effort?: string;
    providerInstance: RouterProviderLike;
  } | null;
  getHardwareSnapshot: (options: Record<string, any>, ttlMs?: number) => Promise<DeviceSpecsSnapshot>;
  findUsableCloudFallback: () => Record<string, any> | null;
  recordUsage: (sessionId: string | undefined, provider: string, model: string, usage: any) => void;
}

export function resolveDefaultModelForProvider(config: Record<string, any>, providerName: string): string {
  const p = (providerName || '').toLowerCase();
  const defaults: Record<string, string> = {
    gemini: config.providers?.gemini?.model || 'gemini-3.5-flash',
    openai: config.providers?.openai?.model || 'gpt-5-mini-2025-08-07',
    anthropic: config.providers?.anthropic?.model || 'claude-fable-5-2',
    deepseek: config.providers?.deepseek?.model || 'deepseek-chat',
    kimi: config.providers?.kimi?.model || 'kimi-k2-0711-preview',
    moonshot: config.providers?.kimi?.model || 'kimi-k2-0711-preview',
    qwen: config.providers?.qwen?.model || 'qwen-plus',
    dashscope: config.providers?.qwen?.model || 'qwen-plus',
    glm: config.providers?.glm?.model || 'glm-4.5-flash',
    zhipu: config.providers?.glm?.model || 'glm-4.5-flash',
    openrouter: config.providers?.openrouter?.model || 'openrouter/free',
    groq: config.providers?.groq?.model || 'llama-3.3-70b-versatile',
    cerebras: config.providers?.cerebras?.model || 'llama-3.3-70b',
    mistral: config.providers?.mistral?.model || 'mistral-small-latest',
    sambanova: config.providers?.sambanova?.model || 'Meta-Llama-3.3-70B-Instruct',
    github: config.providers?.github?.model || 'gpt-4o-mini',
    'github-models': config.providers?.github?.model || 'gpt-4o-mini',
    local: config.providers?.local?.model || 'auto',
    lmstudio: config.providers?.lmstudio?.model || 'local-model',
    vllm: config.providers?.vllm?.model || 'default',
    mock: config.providers?.mock?.model || 'mock-reasoning'
  };
  return defaults[p] || 'default';
}

/**
 * Evaluate pre-primary routing stages (budget guardrail, complexity routing,
 * phase-based routing, and hardware pressure routing). Returns a chat response
 * if one of these stages handled the request, or `null` to continue to primary.
 */
export async function tryPrePrimaryRoutes(
  host: PreRouteHost,
  primaryName: string,
  primaryModel: string,
  chatParams: Record<string, any>,
  options: Record<string, any>
): Promise<Record<string, any> | null> {
  const isLocal = isLocalProvider(primaryName);

  // 0. Per-session budget guardrails (token & cost ceiling)
  const budget = options.budget || host.routingConfig.budget;
  if (budget) {
    const check = host.budgetLedger.checkBudget(options.sessionId, budget);
    if (check.exceeded) {
      if (budget.fallbackToLocal && !isLocal && budget.localTarget) {
        const localTarget = budget.localTarget;
        const localProv = host.getOrCreateProvider(localTarget);
        host.onEvent('route_decision', {
          reason: 'budget_exceeded_local_fallback',
          fromProvider: primaryName,
          toProvider: localTarget.provider,
          toModel: localTarget.model
        });
        const res = await localProv.chat(chatParams);
        return {
          ...res,
          routedProvider: localTarget.provider,
          routedModel: localTarget.model,
          routedProviderInstance: localProv,
          fallbackUsed: true
        };
      }
      const budgetErr: Error & { code?: string } = new Error(
        check.overCost
          ? `Session cost budget exceeded ($${check.estimatedCostUsd.toFixed(4)} >= $${budget.maxSessionCostUsd})`
          : `Session token budget exceeded (${check.totalTokens} >= ${budget.maxSessionTokens})`
      );
      budgetErr.code = 'BUDGET_EXCEEDED';
      throw budgetErr;
    }
  }

  // 0b. Complexity-aware hybrid routing
  const complexityCfg = options.complexityRouting || host.routingConfig.complexityRouting;
  if (complexityCfg?.enabled) {
    const complexity = typeof complexityCfg.classifier === 'function'
      ? await complexityCfg.classifier(chatParams)
      : (await host.systemOne?.classifyComplexity?.(chatParams)) || classifyComplexity(chatParams);
    if (complexity === 'simple' && !isLocal && complexityCfg.simpleToLocal && complexityCfg.localTarget) {
      const target = complexityCfg.localTarget;
      const localProv = host.providerFactory({ ...host.config, ...target });
      host.stats.complexityRoutes++;
      host.onEvent('route_decision', { complexity, fromProvider: primaryName, toProvider: target.provider, toModel: target.model });
      const res = await localProv.chat(chatParams);
      return { ...res, routedProvider: target.provider, routedModel: target.model, fallbackUsed: false, complexityRouted: true };
    }
    if (complexity === 'complex' && isLocal && complexityCfg.complexToCloud && complexityCfg.cloudTarget && host.canUseCandidate(complexityCfg.cloudTarget)) {
      const target = complexityCfg.cloudTarget;
      const cloudProv = host.providerFactory({ ...host.config, ...target });
      let adaptedTools = chatParams.tools;
      if (options.getToolsForProvider) adaptedTools = options.getToolsForProvider(target.provider);
      host.stats.complexityRoutes++;
      host.onEvent('route_decision', { complexity, fromProvider: primaryName, toProvider: target.provider, toModel: target.model });
      const res = await cloudProv.chat({ ...chatParams, tools: adaptedTools });
      host.recordUsage(options.sessionId, target.provider, target.model, res.usage);
      return { ...res, routedProvider: target.provider, routedModel: target.model, routedProviderInstance: cloudProv, fallbackUsed: false, complexityRouted: true };
    }
  }

  // 0b-2. Phase-based model routing (explore / plan / edit / verify / synthesize)
  const phaseTarget = options.phase ? host.resolvePhaseTarget(options.phase as ExecutionPhase) : null;
  if (phaseTarget) {
    let adaptedTools = chatParams.tools;
    if (options.getToolsForProvider && phaseTarget.provider !== primaryName) {
      adaptedTools = options.getToolsForProvider(phaseTarget.provider);
    }
    const phaseParams = {
      ...chatParams,
      tools: adaptedTools,
      ...(phaseTarget.effort ? { effort: phaseTarget.effort } : {})
    };
    host.onEvent('route_decision', {
      reason: 'phase_route',
      phase: options.phase,
      fromProvider: primaryName,
      toProvider: phaseTarget.provider,
      toModel: phaseTarget.model,
      effort: phaseTarget.effort
    });
    try {
      const res = await phaseTarget.providerInstance.chat(phaseParams);
      host.recordUsage(options.sessionId, phaseTarget.provider, phaseTarget.model, res.usage);
      return {
        ...res,
        routedProvider: phaseTarget.provider,
        routedModel: phaseTarget.model,
        routedProviderInstance: phaseTarget.providerInstance,
        fallbackUsed: false,
        phaseRouted: options.phase
      };
    } catch (phaseErr: any) {
      if (phaseErr?.name === 'AbortError' || chatParams.signal?.aborted) throw phaseErr;
      // Fall through cleanly to normal primary/fallback routing on phase-target error
    }
  }

  // 0c. Hardware-aware VRAM / RAM / Thermal routing for local inference
  const hwCfg = options.hardwareRouting || host.routingConfig.hardwareRouting;
  if (hwCfg?.enabled && isLocal) {
    const ttlMs = Number(hwCfg.cacheTtlMs ?? 5000);
    const specs = await host.getHardwareSnapshot(options, ttlMs);
    const gpus = Array.isArray(specs?.gpus) ? specs.gpus : [];
    const freeVramList = gpus
      .map((g) => (typeof g.vramFreeMb === 'number' ? g.vramFreeMb : g.vramTotalMb > 0 && typeof g.vramUsedMb === 'number' ? Math.max(0, g.vramTotalMb - g.vramUsedMb) : null))
      .filter((v): v is number => typeof v === 'number');
    const freeVramMb = freeVramList.length > 0 ? Math.max(...freeVramList) : null;
    const freeRamMb = Math.round(Number(specs?.ram?.freeGb ?? 0) * 1024);
    const maxTempC = gpus.length > 0 ? Math.max(...gpus.map((g) => Number(g.temperatureC ?? 0))) : 0;

    const minFreeVramMb = Number(hwCfg.minFreeVramMb ?? 1536);
    const minFreeRamMb = Number(hwCfg.minFreeRamMb ?? 1024);
    const maxTempLimit = Number(hwCfg.maxTempC ?? 88);

    let hardwareReason: string | null = null;
    if (minFreeVramMb > 0 && freeVramMb !== null && freeVramMb < minFreeVramMb) {
      hardwareReason = `hardware_vram_pressure (${freeVramMb}MB < ${minFreeVramMb}MB)`;
    } else if (minFreeRamMb > 0 && freeRamMb > 0 && freeRamMb < minFreeRamMb) {
      hardwareReason = `hardware_ram_pressure (${freeRamMb}MB < ${minFreeRamMb}MB)`;
    } else if (maxTempLimit > 0 && maxTempC >= maxTempLimit) {
      hardwareReason = `hardware_thermal_pressure (${maxTempC}C >= ${maxTempLimit}C)`;
    }

    if (hardwareReason) {
      const cloudTarget =
        hwCfg.cloudTarget && host.canUseCandidate(hwCfg.cloudTarget)
          ? hwCfg.cloudTarget
          : hwCfg.autoCloudFallback !== false
            ? host.findUsableCloudFallback()
            : null;
      const target = cloudTarget || hwCfg.localFallbackTarget || null;

      if (target) {
        const targetProv = target.providerInstance || host.providerFactory({ ...host.config, ...target });
        let adaptedTools = chatParams.tools;
        if (options.getToolsForProvider && target.provider) {
          adaptedTools = options.getToolsForProvider(target.provider);
        }
        host.stats.hardwareRoutes++;
        host.onEvent('route_decision', {
          reason: hardwareReason,
          fromProvider: primaryName,
          fromModel: primaryModel,
          toProvider: target.provider,
          toModel: target.model,
          freeVramMb,
          freeRamMb,
          maxTempC
        });
        const res = await targetProv.chat({ ...chatParams, tools: adaptedTools });
        host.recordUsage(options.sessionId, target.provider, target.model, res.usage);
        return {
          ...res,
          routedProvider: target.provider,
          routedModel: target.model,
          routedProviderInstance: targetProv,
          fallbackUsed: true,
          hardwareRouted: true,
          hardwareReason
        };
      }
    }
  }

  return null;
}
