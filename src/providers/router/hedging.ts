import type { RouterProviderLike } from '../router.js';
import { isLocalProvider } from './classifiers.js';
import { redactChatParamsForCloudEscalation } from './preRoutes.js';

export interface HedgedChatDeps {
  getOrCreateProvider: (candidate: Record<string, any>) => RouterProviderLike;
  beginRequestLoad: (provider: string, model: string) => void;
  endRequestLoad: (provider: string, model: string) => void;
  recordTelemetry: (provider: string, model: string, latencyMs: number, ttftMs: number | null) => void;
  recordSuccess: (provider: string, model: string) => void;
  recordUsage: (sessionId: string | undefined, provider: string, model: string, usage: any) => void;
  recordLastKnownGood: (sessionId: string | undefined, provider: string, model: string) => void;
  onHedgeWon: (event: Record<string, unknown>) => void;
}

/**
 * Speculative hedged request: if primary doesn't emit a first token or resolve within `delayMs`,
 * launch the top healthy fallback in parallel and cancel the loser as soon as a winner emerges.
 */
export async function executeHedgedChat(
  deps: HedgedChatDeps,
  primaryProvider: any,
  primaryName: string,
  primaryModel: string,
  hedgeCandidate: Record<string, any>,
  chatParams: Record<string, any>,
  delayMs: number,
  options: Record<string, any> = {}
): Promise<Record<string, any>> {
  const externalSignal: AbortSignal | undefined = chatParams.signal;
  const origOnToken = typeof chatParams.onToken === 'function' ? chatParams.onToken : undefined;
  const origOnToolCallReady = typeof chatParams.onToolCallReady === 'function' ? chatParams.onToolCallReady : undefined;

  const makeLinkedController = () => {
    const ctrl = new AbortController();
    const onExt = () => ctrl.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) ctrl.abort(externalSignal.reason);
      else externalSignal.addEventListener('abort', onExt, { once: true });
    }
    return {
      controller: ctrl,
      cleanup: () => {
        if (externalSignal) externalSignal.removeEventListener('abort', onExt);
      }
    };
  };

  const primaryLink = makeLinkedController();
  let hedgeController: AbortController | null = null;
  const cleanups: Array<() => void> = [primaryLink.cleanup];
  let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
  let winner: 'primary' | 'hedge' | null = null;
  let primaryFirstTokenAt: number | null = null;
  let hedgeFirstTokenAt: number | null = null;
  let emittedLiveTokens = 0;
  const primaryStart = Date.now();
  let hedgeStart = 0;

  const primaryBuf: string[] = [];
  const hedgeBuf: string[] = [];
  const primaryToolBuf: any[] = [];
  const hedgeToolBuf: any[] = [];

  const claimWinner = (who: 'primary' | 'hedge') => {
    if (winner) return winner === who;
    winner = who;
    if (hedgeTimer) {
      clearTimeout(hedgeTimer);
      hedgeTimer = null;
    }
    if (who === 'primary') {
      hedgeController?.abort(new Error('Hedge cancelled: primary won'));
      if (origOnToken) {
        for (const tok of primaryBuf) {
          emittedLiveTokens++;
          origOnToken(tok);
        }
        primaryBuf.length = 0;
      }
      if (origOnToolCallReady) {
        for (const tc of primaryToolBuf) {
          try { origOnToolCallReady(tc); } catch { /* non-fatal */ }
        }
        primaryToolBuf.length = 0;
      }
    } else {
      primaryLink.controller.abort(new Error('Primary cancelled: hedge won'));
      if (origOnToken) {
        for (const tok of hedgeBuf) {
          emittedLiveTokens++;
          origOnToken(tok);
        }
        hedgeBuf.length = 0;
      }
      if (origOnToolCallReady) {
        for (const tc of hedgeToolBuf) {
          try { origOnToolCallReady(tc); } catch { /* non-fatal */ }
        }
        hedgeToolBuf.length = 0;
      }
    }
    return true;
  };

  const runPrimary = async () => {
    const params = {
      ...chatParams,
      signal: primaryLink.controller.signal,
      ...(origOnToken
        ? {
          onToken: (tok: string) => {
            if (primaryFirstTokenAt === null) primaryFirstTokenAt = Date.now() - primaryStart;
            if (winner === 'primary') {
              emittedLiveTokens++;
              origOnToken(tok);
            } else if (!winner) {
              primaryBuf.push(tok);
              claimWinner('primary');
            }
          }
        }
        : {}),
      ...(origOnToolCallReady
        ? {
          onToolCallReady: (tc: any) => {
            if (winner === 'primary') {
              try { origOnToolCallReady(tc); } catch { /* non-fatal */ }
            } else if (!winner) {
              primaryToolBuf.push(tc);
              claimWinner('primary');
            }
          }
        }
        : {})
    };
    deps.beginRequestLoad(primaryName, primaryModel);
    try {
      const res = await primaryProvider.chat(params);
      const latencyMs = Date.now() - primaryStart;
      deps.recordTelemetry(primaryName, primaryModel, latencyMs, primaryFirstTokenAt);
      deps.recordSuccess(primaryName, primaryModel);
      claimWinner('primary');
      return { who: 'primary' as const, response: res, latencyMs, ttftMs: primaryFirstTokenAt };
    } finally {
      deps.endRequestLoad(primaryName, primaryModel);
    }
  };

  const runHedge = async () => {
    const hLink = makeLinkedController();
    hedgeController = hLink.controller;
    cleanups.push(hLink.cleanup);
    hedgeStart = Date.now();
    const targetProvider = deps.getOrCreateProvider(hedgeCandidate);
    const hedgeModel = targetProvider.model || hedgeCandidate.model;
    let adaptedTools = chatParams.tools;
    if (options.getToolsForProvider && typeof options.getToolsForProvider === 'function') {
      adaptedTools = options.getToolsForProvider(hedgeCandidate.provider);
    }
    const crossingLocalToCloud = isLocalProvider(primaryName) && !isLocalProvider(hedgeCandidate.provider);
    const baseHedgeParams = crossingLocalToCloud
      ? redactChatParamsForCloudEscalation({ ...chatParams, tools: adaptedTools })
      : { ...chatParams, tools: adaptedTools };
    const params = {
      ...baseHedgeParams,
      signal: hLink.controller.signal,
      ...(origOnToken
        ? {
          onToken: (tok: string) => {
            if (hedgeFirstTokenAt === null) hedgeFirstTokenAt = Date.now() - hedgeStart;
            if (winner === 'hedge') {
              emittedLiveTokens++;
              origOnToken(tok);
            } else if (!winner) {
              hedgeBuf.push(tok);
              claimWinner('hedge');
            }
          }
        }
        : {}),
      ...(origOnToolCallReady
        ? {
          onToolCallReady: (tc: any) => {
            if (winner === 'hedge') {
              try { origOnToolCallReady(tc); } catch { /* non-fatal */ }
            } else if (!winner) {
              hedgeToolBuf.push(tc);
              claimWinner('hedge');
            }
          }
        }
        : {})
    };
    deps.beginRequestLoad(hedgeCandidate.provider, hedgeModel);
    try {
      const res = await targetProvider.chat(params);
      const latencyMs = Date.now() - hedgeStart;
      deps.recordTelemetry(hedgeCandidate.provider, hedgeModel, latencyMs, hedgeFirstTokenAt);
      deps.recordSuccess(hedgeCandidate.provider, hedgeModel);
      claimWinner('hedge');
      return {
        who: 'hedge' as const,
        response: res,
        latencyMs,
        ttftMs: hedgeFirstTokenAt,
        modelName: hedgeModel,
        providerInstance: targetProvider,
        redacted: crossingLocalToCloud
      };
    } finally {
      deps.endRequestLoad(hedgeCandidate.provider, hedgeModel);
    }
  };

  try {
    const result = await new Promise<any>((resolve, reject) => {
      let settled = false;
      let primaryErr: any = null;
      let hedgeStarted = false;
      let hedgeErr: any = null;
      let pendingCount = 1;

      const makeAbortErr = () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        return err;
      };

      const finishReject = (overrideErr?: any) => {
        if (settled) return;
        settled = true;
        if (hedgeTimer) {
          clearTimeout(hedgeTimer);
          hedgeTimer = null;
        }
        let chosenErr = overrideErr;
        if (!chosenErr) {
          if (externalSignal?.aborted) {
            chosenErr = primaryErr?.name === 'AbortError' ? primaryErr : hedgeErr?.name === 'AbortError' ? hedgeErr : makeAbortErr();
          } else if (winner === 'hedge') {
            chosenErr = hedgeErr || primaryErr;
          } else if (winner === 'primary') {
            chosenErr = primaryErr || hedgeErr;
          } else {
            // Prefer non-abort errors over synthetic loser cancellation errors
            const nonAbortPrimary = primaryErr && primaryErr.name !== 'AbortError' ? primaryErr : null;
            const nonAbortHedge = hedgeErr && hedgeErr.name !== 'AbortError' ? hedgeErr : null;
            chosenErr = nonAbortPrimary || nonAbortHedge || primaryErr || hedgeErr;
          }
        }
        const finalErr = chosenErr || new Error('Hedged request failed');
        if (emittedLiveTokens > 0 && finalErr && typeof finalErr === 'object') {
          finalErr._emittedTokens = emittedLiveTokens;
        }
        reject(finalErr);
      };

      const onExternalAbort = () => {
        finishReject(makeAbortErr());
      };
      if (externalSignal) {
        if (externalSignal.aborted) {
          finishReject(makeAbortErr());
          return;
        }
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        cleanups.push(() => externalSignal.removeEventListener('abort', onExternalAbort));
      }

      const launchHedge = () => {
        if (settled || winner || hedgeStarted || externalSignal?.aborted) return;
        hedgeStarted = true;
        pendingCount++;
        runHedge().then(
          (r) => {
            pendingCount--;
            if (!settled && winner === 'hedge') {
              settled = true;
              resolve(r);
            } else if (!settled && pendingCount === 0) {
              finishReject();
            }
          },
          (err) => {
            hedgeErr = err;
            pendingCount--;
            if (externalSignal?.aborted) {
              finishReject();
              return;
            }
            if (winner === 'hedge' || pendingCount === 0) {
              finishReject();
            }
          }
        );
      };

      hedgeTimer = setTimeout(launchHedge, Math.max(50, delayMs));

      runPrimary().then(
        (r) => {
          pendingCount--;
          if (!settled && winner === 'primary') {
            settled = true;
            resolve(r);
          } else if (!settled && pendingCount === 0) {
            finishReject();
          }
        },
        (err) => {
          primaryErr = err;
          pendingCount--;
          if (externalSignal?.aborted) {
            finishReject();
            return;
          }
          if (!hedgeStarted && !winner) {
            finishReject();
          } else if (winner === 'primary' || pendingCount === 0) {
            finishReject();
          }
        }
      );
    });

    if (result.who === 'hedge') {
      deps.recordLastKnownGood(options.sessionId, hedgeCandidate.provider, result.modelName);
      deps.recordUsage(options.sessionId, hedgeCandidate.provider, result.modelName, result.response.usage);
      const hedgeEvent = {
        fromProvider: primaryName,
        fromModel: primaryModel,
        toProvider: hedgeCandidate.provider,
        toModel: result.modelName,
        reasonType: 'hedged_failover',
        reason: `Hedged fallback won (delay ${delayMs}ms)`,
        hedgeDelayMs: delayMs,
        ...(result.redacted ? { redacted: true } : {}),
        ttftMs: result.ttftMs,
        latencyMs: result.latencyMs,
        timestamp: new Date().toISOString()
      };
      deps.onHedgeWon(hedgeEvent);
      return {
        ...result.response,
        routedProvider: hedgeCandidate.provider,
        routedModel: result.modelName,
        routedProviderInstance: result.providerInstance || deps.getOrCreateProvider(hedgeCandidate),
        fallbackUsed: true,
        fallbackInfo: hedgeEvent,
        hedged: true,
        ...(result.redacted ? { redactedForCloud: true } : {}),
        ttftMs: result.ttftMs,
        latencyMs: result.latencyMs
      };
    }

    deps.recordLastKnownGood(options.sessionId, primaryName, primaryModel);
    deps.recordUsage(options.sessionId, primaryName, primaryModel, result.response.usage);
    return {
      ...result.response,
      routedProvider: primaryProvider.name || primaryName,
      routedModel: primaryProvider.model || primaryModel,
      routedProviderInstance: primaryProvider,
      fallbackUsed: false,
      hedged: false,
      ttftMs: result.ttftMs,
      latencyMs: result.latencyMs
    };
  } finally {
    if (hedgeTimer) clearTimeout(hedgeTimer);
    for (const fn of cleanups) fn();
  }
}
