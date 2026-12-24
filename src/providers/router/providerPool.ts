import { createProvider, resolveProviderApiKeys, hashApiKeyId } from '../index.js';
import type { ProviderHealthTracker } from './healthTracker.js';
import {
  isLocalProvider as isRouterLocalProvider,
  isOverloadError as isRouterOverloadError,
  isRateLimitError as isRouterRateLimitError,
  isContextLimitError as isRouterContextLimitError,
  isTerminalKeyError as isRouterTerminalKeyError
} from './classifiers.js';

export interface ProviderPoolHost {
  config: Record<string, any>;
  routingConfig: Record<string, any>;
  health: ProviderHealthTracker;
  stats: { keyRotations: number };
  providerFactory: (cfg: Record<string, any>) => any;
  _providerCache: Map<string, any>;
  onEvent: (event: string, payload: Record<string, unknown>) => void;
  getDefaultModelForProvider(providerName: string): string;
  _cooldownKey(provider: string, model?: string): string;
  markCooldown(provider: string, model?: string, retryAfterMs?: number): void;
  recordFailure(provider: string, model?: string): void;
}

export function getOrCreatePooledProvider(
  host: ProviderPoolHost,
  target: Record<string, any>,
  apiKeyOverride?: string
) {
  if (target.providerInstance && !apiKeyOverride) return target.providerInstance;
  const pName = String(target.provider || '').toLowerCase();
  const mName = target.model || host.getDefaultModelForProvider(pName);
  let chosenKey = apiKeyOverride || target.apiKey;
  if (!chosenKey && !isRouterLocalProvider(pName)) {
    const pool = resolveProviderApiKeys(pName, host.config, target);
    if (pool.length > 0) {
      const keyIds = pool.map(hashApiKeyId);
      const availIdx = host.health.selectAvailableKeyIndex(pName, keyIds);
      if (availIdx >= 0) {
        chosenKey = pool[availIdx];
      }
    }
  }
  const keySuffix = chosenKey ? `#${hashApiKeyId(chosenKey)}` : '';
  const cacheKey = `${host._cooldownKey(pName, mName)}${keySuffix}`;
  if (host.providerFactory === createProvider && host._providerCache.has(cacheKey)) {
    return host._providerCache.get(cacheKey);
  }
  // Strip primary-provider-specific top-level overrides (`baseUrl`, `apiKey`, `model`, `headers`)
  // when instantiating a different provider so credentials and endpoints never leak across providers.
  const cfgProvider = String(host.config?.provider || '').toLowerCase();
  const sameProvider = Boolean(cfgProvider && cfgProvider === pName);
  const sanitizedBaseConfig: Record<string, any> = { ...host.config };
  if (!sameProvider) {
    delete sanitizedBaseConfig.provider;
    delete sanitizedBaseConfig.model;
    delete sanitizedBaseConfig.baseUrl;
    delete sanitizedBaseConfig.apiKey;
    delete sanitizedBaseConfig.headers;
  }
  const inst = host.providerFactory({
    ...sanitizedBaseConfig,
    ...target,
    provider: pName,
    model: mName,
    ...(chosenKey ? { apiKey: chosenKey } : {})
  });
  if (host.providerFactory === createProvider) {
    host._providerCache.set(cacheKey, inst);
  }
  return inst;
}

export function resolveProviderKeyId(
  providerInstance: any,
  candidate?: Record<string, any>
): string | null {
  const rawKey = providerInstance?.apiKey || candidate?.apiKey;
  if (typeof rawKey === 'string' && rawKey.trim()) {
    return hashApiKeyId(rawKey.trim());
  }
  return null;
}

export function tryRotateSiblingApiKey(
  host: ProviderPoolHost,
  providerName: string,
  modelName: string,
  currentKeyId: string | null,
  candidate?: Record<string, any>
): { providerInstance: any; keyId: string; apiKey: string } | null {
  const pName = String(providerName || '').toLowerCase();
  if (isRouterLocalProvider(pName)) return null;
  const pool = resolveProviderApiKeys(pName, host.config, candidate);
  if (pool.length <= 1) return null;

  const keyIds = pool.map(hashApiKeyId);
  const curIdx = currentKeyId ? keyIds.indexOf(currentKeyId) : -1;
  const startIdx = curIdx >= 0 ? (curIdx + 1) % pool.length : 0;
  const nextIdx = host.health.selectAvailableKeyIndex(pName, keyIds, startIdx);
  if (nextIdx < 0 || keyIds[nextIdx] === currentKeyId) return null;

  const nextApiKey = pool[nextIdx];
  const nextKeyId = keyIds[nextIdx];
  const nextInst = getOrCreatePooledProvider(
    host,
    { ...candidate, provider: pName, model: modelName, providerInstance: null },
    nextApiKey
  );
  host.stats.keyRotations++;
  host.onEvent('key_rotated', {
    provider: pName,
    model: modelName,
    fromKeyId: currentKeyId,
    toKeyId: nextKeyId,
    poolSize: pool.length,
    timestamp: new Date().toISOString()
  });
  return { providerInstance: nextInst, keyId: nextKeyId, apiKey: nextApiKey };
}

export function handleScopedProviderFailure(
  host: ProviderPoolHost,
  providerName: string,
  modelName: string,
  keyId: string | null,
  err: any,
  candidate?: Record<string, any>
): void {
  if (err?.rateLimit) {
    host.health.recordRateLimitHeaders(providerName, modelName, err.rateLimit);
  }
  const status = Number(err?.status ?? err?.statusCode ?? 0);
  const msg = String(err?.message || '');

  // Layer 2 (Terminal): 401 / 402 / revoked / out-of-credits -> quarantine key, do not trip provider breaker
  if (isRouterTerminalKeyError(err)) {
    if (keyId) {
      host.health.markKeyTerminal(providerName, keyId, status || 401, msg.slice(0, 200));
      const pool = resolveProviderApiKeys(providerName, host.config, candidate);
      const keyIds = pool.map(hashApiKeyId);
      if (pool.length <= 1 || host.health.areAllKeysTerminal(providerName, keyIds)) {
        host.health.markModelLockout(providerName, modelName, 300_000, status || 401, msg.slice(0, 200));
      }
    } else {
      host.health.markModelLockout(providerName, modelName, 300_000, status || 401, msg.slice(0, 200));
    }
    return;
  }

  // Layer 2 (Rate Limit): bench this key; only cool down model if no sibling keys remain
  if (isRouterRateLimitError(err)) {
    if (keyId) {
      host.health.markKeyCooldown(providerName, keyId, err.retryAfterMs);
      const pool = resolveProviderApiKeys(providerName, host.config, candidate);
      const keyIds = pool.map(hashApiKeyId);
      if (pool.length <= 1 || host.health.selectAvailableKeyIndex(providerName, keyIds) < 0) {
        host.markCooldown(providerName, modelName, err.retryAfterMs);
      }
    } else {
      host.markCooldown(providerName, modelName, err.retryAfterMs);
    }
    return;
  }

  // Layer 3 (Model Lockout): 403 / 404 locks only that model, never the whole provider
  if (status === 403 || status === 404) {
    host.health.markModelLockout(providerName, modelName, undefined, status, msg.slice(0, 200));
    return;
  }

  // Layer 1 (Provider Outage): 408 / 500 / 502 / 503 / 504 / 529
  if (status === 408 || status === 500 || status === 502 || status === 503 || status === 504 || status === 529 || isRouterOverloadError(err)) {
    host.health.recordProviderOutage(providerName, err.retryAfterMs);
    if (status === 408 || status === 529 || isRouterOverloadError(err)) {
      host.markCooldown(providerName, modelName, err.retryAfterMs || host.routingConfig.overloadCooldownMs || 8000);
    } else {
      host.recordFailure(providerName, modelName);
    }
    return;
  }

  if (!isRouterContextLimitError(err) && status !== 400) {
    host.recordFailure(providerName, modelName);
  }
}
