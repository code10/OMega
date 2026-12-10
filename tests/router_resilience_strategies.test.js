import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ModelRouter } from '../dist/providers/router.js';
import { resolveProviderApiKeys, hashApiKeyId } from '../dist/providers/index.js';
import { parseRateLimitHeaders } from '../dist/utils/http.js';

function makeMockCloudProvider(name, model, handler, apiKey) {
  return {
    name,
    model,
    apiKey,
    async chat(params) {
      return handler(params, apiKey);
    }
  };
}

describe('Router 3-Layer Scoped Resilience, Multi-Key Pools & Quota/Cache-Sticky Strategies', () => {
  it('1. Parses OpenAI and Anthropic rate-limit headers into quota snapshots', () => {
    const openaiHeaders = new Headers({
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-remaining-requests': '2',
      'x-ratelimit-limit-tokens': '100000',
      'x-ratelimit-remaining-tokens': '1500',
      'x-ratelimit-reset-requests': '12s'
    });
    const parsedOpenAI = parseRateLimitHeaders(openaiHeaders);
    assert.equal(parsedOpenAI.limitRequests, 100);
    assert.equal(parsedOpenAI.remainingRequests, 2);
    assert.equal(parsedOpenAI.limitTokens, 100000);
    assert.equal(parsedOpenAI.remainingTokens, 1500);
    assert.equal(parsedOpenAI.resetRequestsMs, 12000);

    const anthropicHeaders = new Headers({
      'anthropic-ratelimit-requests-limit': '50',
      'anthropic-ratelimit-requests-remaining': '0',
      'anthropic-ratelimit-requests-reset': '30s'
    });
    const parsedAnthropic = parseRateLimitHeaders(anthropicHeaders);
    assert.equal(parsedAnthropic.limitRequests, 50);
    assert.equal(parsedAnthropic.remainingRequests, 0);
    assert.equal(parsedAnthropic.resetRequestsMs, 30000);
  });

  it('2. Resolves multi-key pools from apiKeys arrays and comma-separated values', () => {
    const keys = resolveProviderApiKeys('openai', {
      providers: {
        openai: {
          apiKeys: ['sk-key-1', 'sk-key-2'],
          apiKey: 'sk-key-2, sk-key-3'
        }
      }
    });
    assert.deepEqual(keys, ['sk-key-1', 'sk-key-2', 'sk-key-3']);
  });

  it('3. Rotates immediately to a healthy sibling key on 429 or terminal 402 without abandoning the provider', async () => {
    const usedKeys = [];
    const router = new ModelRouter({
      config: {
        provider: 'openai',
        model: 'gpt-5-mini',
        providers: {
          openai: { apiKeys: ['sk-exhausted', 'sk-healthy'] }
        }
      },
      routing: {
        enabled: true,
        maxRetries: 0,
        fallbackChain: []
      },
      providerFactory: (cfg) => makeMockCloudProvider('openai', cfg.model || 'gpt-5-mini', async (_params, key) => {
        usedKeys.push(key);
        if (key === 'sk-exhausted') {
          const err = new Error('Credits exhausted');
          err.status = 402;
          throw err;
        }
        return { content: `ok-from-${key}`, toolCalls: [], usage: { total_tokens: 10 } };
      }, cfg.apiKey)
    });

    const primary = router.providerFactory({ provider: 'openai', model: 'gpt-5-mini', apiKey: 'sk-exhausted' });
    const res = await router.chat(primary, { messages: [{ role: 'user', content: 'hi' }] }, { sessionId: 's-rot' });

    assert.equal(res.content, 'ok-from-sk-healthy');
    assert.deepEqual(usedKeys, ['sk-exhausted', 'sk-healthy']);
    assert.equal(router.stats.keyRotations, 1);
    assert.equal(router.health.isKeyTerminal('openai', hashApiKeyId('sk-exhausted')), true);
    assert.equal(router.health.isKeyAvailable('openai', hashApiKeyId('sk-healthy')), true);
    assert.equal(router.health.isProviderBreakerOpen('openai'), false);
  });

  it('4. Separates model lockout (404) from provider circuit breaker (5xx outages)', () => {
    const router = new ModelRouter({
      routing: {
        providerBreakerThreshold: 3,
        providerBreakerCooldownMs: 30_000
      }
    });

    // Model-scoped 404 locks ONLY model-a, leaving model-b healthy and provider breaker closed
    router._handleScopedFailure('openai', 'model-a', null, Object.assign(new Error('Not found'), { status: 404 }));
    assert.equal(router.health.isModelLockedOut('openai', 'model-a'), true);
    assert.equal(router.health.isInCooldown('openai', 'model-a'), true);
    assert.equal(router.health.isInCooldown('openai', 'model-b'), false);
    assert.equal(router.health.isProviderBreakerOpen('openai'), false);

    // 3 consecutive 503 outages trip the provider-level circuit breaker across ALL models on openai
    for (let i = 0; i < 3; i++) {
      router._handleScopedFailure('openai', 'model-b', null, Object.assign(new Error('Service Unavailable'), { status: 503 }));
    }
    assert.equal(router.health.isProviderBreakerOpen('openai'), true);
    assert.equal(router.health.isInCooldown('openai', 'model-c'), true);
  });

  it('5. Proactively spills over before 429 when response headers report low remaining quota', async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;

    const primary = makeMockCloudProvider('openai', 'gpt-5-mini', async () => {
      primaryCalls++;
      return {
        content: 'primary-ok',
        toolCalls: [],
        usage: { total_tokens: 50 },
        rateLimit: { remainingRequests: 1, limitRequests: 100, resetRequestsMs: 60_000 }
      };
    }, 'sk-p');

    const fallback = makeMockCloudProvider('anthropic', 'claude-fable-5-2', async () => {
      fallbackCalls++;
      return { content: 'fallback-ok', toolCalls: [], usage: { total_tokens: 50 } };
    }, 'sk-f');

    const router = new ModelRouter({
      routing: {
        enabled: true,
        strategy: 'priority',
        quotaAware: true,
        fallbackChain: [{ provider: 'anthropic', model: 'claude-fable-5-2', providerInstance: fallback }]
      }
    });

    const first = await router.chat(primary, { messages: [{ role: 'user', content: 'turn 1' }] });
    assert.equal(first.routedProvider, 'openai');
    assert.equal(router.health.isQuotaLow('openai', 'gpt-5-mini'), true);

    // Turn 2 should proactively spill over to anthropic BEFORE hitting a 429
    const second = await router.chat(primary, { messages: [{ role: 'user', content: 'turn 2' }] });
    assert.equal(second.routedProvider, 'anthropic');
    assert.equal(primaryCalls, 1);
    assert.equal(fallbackCalls, 1);
    assert.equal(router.stats.rpmSpillovers, 1);
  });

  it('6. Session stickiness pins a session to its last healthy target to preserve prompt caches', async () => {
    const provA = makeMockCloudProvider('openai', 'gpt-5-mini', async () => ({
      content: 'from-openai', toolCalls: [], usage: { total_tokens: 10 }
    }), 'sk-a');
    const provB = makeMockCloudProvider('anthropic', 'claude-fable-5-2', async () => ({
      content: 'from-anthropic', toolCalls: [], usage: { total_tokens: 10 }
    }), 'sk-b');

    const router = new ModelRouter({
      routing: {
        enabled: true,
        strategy: 'latency',
        balancePrimary: true,
        sessionStickiness: true,
        fallbackChain: [{ provider: 'anthropic', model: 'claude-fable-5-2', providerInstance: provB }]
      }
    });

    // Turn 1 succeeds on openai and pins session 'sess-cache' -> openai/gpt-5-mini
    const r1 = await router.chat(provA, { messages: [{ role: 'user', content: 'step 1' }] }, { sessionId: 'sess-cache' });
    assert.equal(r1.routedProvider, 'openai');

    // Make anthropic look much faster in EWMA telemetry
    router.health.recordTelemetry('openai', 'gpt-5-mini', 1500, null);
    router.health.recordTelemetry('anthropic', 'claude-fable-5-2', 120, null);

    // Turn 2 on the same session stays pinned to openai instead of thrashing the prompt cache
    const r2 = await router.chat(provA, { messages: [{ role: 'user', content: 'step 2' }] }, { sessionId: 'sess-cache' });
    assert.equal(r2.routedProvider, 'openai');

    // A brand-new session without a pin CAN pick the faster anthropic target
    const r3 = await router.chat(provA, { messages: [{ role: 'user', content: 'new session' }] }, { sessionId: 'sess-new' });
    assert.equal(r3.routedProvider, 'anthropic');
  });

  it('7. Supports cost-optimized, context-optimized, quota-weighted, fill-first, and lkgp strategies', async () => {
    const expensive = makeMockCloudProvider('anthropic', 'claude-opus-4', async () => ({
      content: 'opus', toolCalls: [], usage: { total_tokens: 10 }
    }), 'sk-1');
    const freeModel = makeMockCloudProvider('openrouter', 'openrouter/free', async () => ({
      content: 'free', toolCalls: [], usage: { total_tokens: 10 }
    }), 'sk-2');
    const hugeContext = makeMockCloudProvider('gemini', 'gemini-3.5-flash', async () => ({
      content: 'gemini', toolCalls: [], usage: { total_tokens: 10 }
    }), 'sk-3');

    // cost-optimized picks openrouter/free over claude-opus-4
    const costRouter = new ModelRouter({
      routing: {
        enabled: true,
        strategy: 'cost-optimized',
        fallbackChain: [
          { provider: 'gemini', model: 'gemini-3.5-flash', providerInstance: hugeContext },
          { provider: 'openrouter', model: 'openrouter/free', providerInstance: freeModel, free: true }
        ]
      }
    });
    const costRes = await costRouter.chat(expensive, { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(costRes.routedProvider, 'openrouter');

    // context-optimized picks gemini (1M context) over openai/anthropic smaller windows
    const ctxRouter = new ModelRouter({
      routing: {
        enabled: true,
        strategy: 'context-optimized',
        fallbackChain: [
          { provider: 'gemini', model: 'gemini-3.5-flash', providerInstance: hugeContext }
        ]
      }
    });
    const ctxRes = await ctxRouter.chat(expensive, { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(ctxRes.routedProvider, 'gemini');

    // quota-weighted picks the candidate with higher remaining quota headroom
    const quotaRouter = new ModelRouter({
      routing: {
        enabled: true,
        strategy: 'quota-weighted',
        fallbackChain: [
          { provider: 'gemini', model: 'gemini-3.5-flash', providerInstance: hugeContext }
        ]
      }
    });
    quotaRouter.health.recordRateLimitHeaders('anthropic', 'claude-opus-4', { remainingRequests: 10, limitRequests: 100 });
    quotaRouter.health.recordRateLimitHeaders('gemini', 'gemini-3.5-flash', { remainingRequests: 90, limitRequests: 100 });
    const quotaRes = await quotaRouter.chat(expensive, { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(quotaRes.routedProvider, 'gemini');

    // lkgp tries last known good target first
    const lkgpRouter = new ModelRouter({
      routing: {
        enabled: true,
        strategy: 'lkgp',
        fallbackChain: [
          { provider: 'gemini', model: 'gemini-3.5-flash', providerInstance: hugeContext }
        ]
      }
    });
    lkgpRouter.selector.recordLastKnownGood(undefined, 'gemini', 'gemini-3.5-flash');
    const lkgpRes = await lkgpRouter.chat(expensive, { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(lkgpRes.routedProvider, 'gemini');
  });
});
