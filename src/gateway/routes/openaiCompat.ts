import crypto from 'node:crypto';
import type http from 'node:http';
import { readJsonBody } from '../httpUtils.js';

export interface OpenAICompatRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  pathname: string;
  agent: any;
  sessionManager: any;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function sendOpenAIError(res: http.ServerResponse, status: number, message: string, type = 'invalid_request_error', code?: string): void {
  sendJson(res, status, {
    error: {
      message,
      type,
      ...(code ? { code } : {})
    }
  });
}

function normalizeUsage(usage: any) {
  if (!usage || typeof usage !== 'object') {
    return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  }
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokenCount ?? usage.promptTokens ?? 0) || 0;
  const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? usage.candidatesTokenCount ?? usage.completionTokens ?? 0) || 0;
  const total = Number(usage.total_tokens ?? usage.totalTokenCount ?? usage.totalTokens ?? (prompt + completion)) || (prompt + completion);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total
  };
}

function formatOpenAIToolCalls(toolCalls: any[]): any[] | undefined {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return undefined;
  return toolCalls.map((tc, idx) => ({
    id: tc.id || `call_${idx}_${crypto.randomBytes(4).toString('hex')}`,
    type: 'function',
    function: {
      name: tc.name,
      arguments: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args || {})
    }
  }));
}

/**
 * OpenAI-compatible `/v1/models` and `/v1/chat/completions` endpoints backed by
 * OMega's ModelRouter (and virtual `omega/agent` model for full autonomous runs).
 */
export async function handleOpenAICompatRoutes(ctx: OpenAICompatRouteContext): Promise<boolean> {
  const { req, res, pathname, agent, sessionManager } = ctx;
  const activeAgent = sessionManager?.getAgent?.() || agent;

  // 1. GET /v1/models
  if (pathname === '/v1/models' && req.method === 'GET') {
    const created = Math.floor(Date.now() / 1000);
    const seen = new Set<string>();
    const models: Array<{ id: string; object: 'model'; created: number; owned_by: string }> = [];
    const pushModel = (id: string, ownedBy: string) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      models.push({ id, object: 'model', created, owned_by: ownedBy });
    };

    pushModel('omega/agent', 'omega');
    pushModel('auto', 'omega');

    const activeProv = String(activeAgent.config?.provider || 'local');
    const activeMod = String(activeAgent.config?.model || 'default');
    pushModel(`${activeProv}/${activeMod}`, activeProv);
    pushModel(activeMod, activeProv);

    const chain = activeAgent.router?.routingConfig?.fallbackChain || [];
    for (const item of chain) {
      const cand = typeof item === 'string' ? { provider: item } : item;
      if (!cand?.provider) continue;
      if (activeAgent.router?.canUseCandidate?.(cand)) {
        const mod = cand.model || activeAgent.router.getDefaultModelForProvider(cand.provider);
        pushModel(`${cand.provider}/${mod}`, cand.provider);
      }
    }

    sendJson(res, 200, { object: 'list', data: models });
    return true;
  }

  // 2. POST /v1/chat/completions
  if (pathname === '/v1/chat/completions' && req.method === 'POST') {
    const body = await readJsonBody(req, res);
    if (!body) return true;

    const rawMessages = Array.isArray(body.messages) ? body.messages : null;
    if (!rawMessages || rawMessages.length === 0) {
      sendOpenAIError(res, 400, '`messages` must be a non-empty array.');
      return true;
    }

    const requestedModel = String(body.model || 'auto').trim();
    const isStream = Boolean(body.stream);
    const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
    const created = Math.floor(Date.now() / 1000);
    const sessionId = String(body.user || req.headers['x-session-id'] || `v1_${completionId}`);

    const abortController = new AbortController();
    req.on('close', () => {
      if (!res.writableEnded) abortController.abort(new Error('Client disconnected'));
    });

    const startSSE = () => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
    };

    const writeChunk = (modelId: string, delta: Record<string, unknown>, finishReason: string | null = null) => {
      if (res.writableEnded) return;
      const chunk = {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: modelId,
        choices: [
          {
            index: 0,
            delta,
            finish_reason: finishReason
          }
        ]
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    };

    try {
      // Virtual model: run full autonomous OMAgent
      if (requestedModel === 'omega/agent') {
        const lastUserMsg = [...rawMessages].reverse().find((m: any) => m?.role === 'user');
        const prompt = typeof lastUserMsg?.content === 'string'
          ? lastUserMsg.content
          : Array.isArray(lastUserMsg?.content)
            ? lastUserMsg.content.map((p: any) => p?.text || '').join('\n')
            : '';

        if (!prompt.trim()) {
          sendOpenAIError(res, 400, 'Virtual model `omega/agent` requires a user message.');
          return true;
        }

        const targetAgent = sessionManager?.getAgent?.(sessionId) || activeAgent;
        const runAgentExclusive = (fn: () => Promise<any>): Promise<any> =>
          typeof sessionManager?.runExclusive === 'function'
            ? sessionManager.runExclusive(targetAgent.sessionId || sessionId, fn)
            : fn();

        if (isStream) {
          startSSE();
          writeChunk('omega/agent', { role: 'assistant' }, null);
          const result = await runAgentExclusive(() =>
            targetAgent.run(prompt, {
              signal: abortController.signal,
              onToken: (tok: string) => writeChunk('omega/agent', { content: tok }, null)
            })
          );
          if (!result.content) {
            writeChunk('omega/agent', { content: '' }, 'stop');
          } else {
            writeChunk('omega/agent', {}, 'stop');
          }
          res.write('data: [DONE]\n\n');
          res.end();
          return true;
        }

        const result = await runAgentExclusive(() =>
          targetAgent.run(prompt, { signal: abortController.signal })
        );
        sendJson(res, 200, {
          id: completionId,
          object: 'chat.completion',
          created,
          model: 'omega/agent',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: result.content || '' },
              finish_reason: 'stop'
            }
          ],
          usage: normalizeUsage(result.usage)
        });
        return true;
      }

      // Gateway routing mode: route through OMega's ModelRouter
      const systemParts: string[] = [];
      const chatMessages: Array<Record<string, any>> = [];
      for (const msg of rawMessages) {
        if (!msg || typeof msg !== 'object') continue;
        const contentStr = typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.map((p: any) => p?.text || '').join('\n')
            : '';
        if (msg.role === 'system' || msg.role === 'developer') {
          if (contentStr) systemParts.push(contentStr);
        } else {
          let mappedToolCalls: Array<{ id: string; name: string; args: Record<string, any> }> | undefined;
          if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
            mappedToolCalls = msg.tool_calls
              .filter((tc: any) => tc && (tc.function?.name || tc.name))
              .map((tc: any, idx: number) => {
                let parsedArgs: Record<string, any> = {};
                const rawArgs = tc.function?.arguments ?? tc.args;
                if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
                  parsedArgs = rawArgs;
                } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
                  try {
                    parsedArgs = JSON.parse(rawArgs);
                  } catch {
                    parsedArgs = { raw: rawArgs };
                  }
                }
                return {
                  id: String(tc.id || `call_${idx}`),
                  name: String(tc.function?.name || tc.name),
                  args: parsedArgs
                };
              });
          }
          chatMessages.push({
            role: msg.role || 'user',
            content: contentStr,
            ...(msg.tool_call_id ? { toolCallId: msg.tool_call_id } : {}),
            ...(msg.name ? { name: msg.name } : {}),
            ...(mappedToolCalls && mappedToolCalls.length > 0 ? { toolCalls: mappedToolCalls } : {})
          });
        }
      }

      // Resolve target provider/model: supports `auto`, `provider/model`, or bare model name
      let targetProvider = activeAgent.provider;
      let targetModel = activeAgent.config?.model || targetProvider?.model || 'default';
      if (requestedModel && requestedModel !== 'auto') {
        const slashIdx = requestedModel.indexOf('/');
        if (slashIdx > 0 && activeAgent.router) {
          const maybeProv = requestedModel.slice(0, slashIdx).toLowerCase();
          const maybeMod = requestedModel.slice(slashIdx + 1);
          const activeProvName = String(activeAgent.config?.provider || '').toLowerCase();
          if (maybeProv === activeProvName && maybeMod === targetModel) {
            targetProvider = activeAgent.provider;
          } else if (activeAgent.router.canUseCandidate({ provider: maybeProv, model: maybeMod })) {
            targetProvider = activeAgent.router.getOrCreateProvider({ provider: maybeProv, model: maybeMod });
            targetModel = maybeMod;
          } else {
            targetModel = requestedModel;
          }
        } else {
          targetModel = requestedModel;
        }
      }

      const chatParams: Record<string, any> = {
        model: targetModel,
        systemPrompt: systemParts.join('\n\n'),
        messages: chatMessages,
        signal: abortController.signal,
        ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
        ...(typeof body.max_tokens === 'number' ? { maxTokens: body.max_tokens } : {}),
        ...(Array.isArray(body.tools) ? { tools: body.tools } : {})
      };

      if (isStream) {
        startSSE();
        let headerSent = false;
        const responseModelId = requestedModel === 'auto'
          ? `${targetProvider?.name || activeAgent.config?.provider || 'omega'}/${targetModel}`
          : requestedModel;

        chatParams.onToken = (tok: string) => {
          if (!headerSent) {
            writeChunk(responseModelId, { role: 'assistant' }, null);
            headerSent = true;
          }
          writeChunk(responseModelId, { content: tok }, null);
        };

        const routed = activeAgent.router
          ? await activeAgent.router.chat(targetProvider, chatParams, { sessionId })
          : await targetProvider.chat(chatParams);

        const finalModelId = routed.routedProvider && routed.routedModel
          ? `${routed.routedProvider}/${routed.routedModel}`
          : responseModelId;

        if (!headerSent) {
          writeChunk(finalModelId, { role: 'assistant', content: routed.content || '' }, null);
        }
        const openAiToolCalls = formatOpenAIToolCalls(routed.toolCalls);
        if (openAiToolCalls) {
          writeChunk(finalModelId, { tool_calls: openAiToolCalls }, 'tool_calls');
        } else {
          writeChunk(finalModelId, {}, 'stop');
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return true;
      }

      const routed = activeAgent.router
        ? await activeAgent.router.chat(targetProvider, chatParams, { sessionId })
        : await targetProvider.chat(chatParams);

      const openAiToolCalls = formatOpenAIToolCalls(routed.toolCalls);
      const finalModelId = routed.routedProvider && routed.routedModel
        ? `${routed.routedProvider}/${routed.routedModel}`
        : requestedModel;

      sendJson(res, 200, {
        id: completionId,
        object: 'chat.completion',
        created,
        model: finalModelId,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: routed.content || '',
              ...(openAiToolCalls ? { tool_calls: openAiToolCalls } : {})
            },
            finish_reason: openAiToolCalls ? 'tool_calls' : 'stop'
          }
        ],
        usage: normalizeUsage(routed.usage),
        omega: {
          routedProvider: routed.routedProvider || targetProvider?.name,
          routedModel: routed.routedModel || targetModel,
          fallbackUsed: Boolean(routed.fallbackUsed)
        }
      });
      return true;
    } catch (err: any) {
      const status = Number(err?.status ?? err?.statusCode ?? 0) || (err?.code === 'BUDGET_EXCEEDED' ? 429 : 502);
      if (res.headersSent) {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({ error: { message: err?.message || 'Upstream error' } })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        }
        return true;
      }
      sendOpenAIError(res, status >= 400 && status < 600 ? status : 502, err?.message || 'Upstream provider error', 'api_error', err?.code);
      return true;
    }
  }

  return false;
}
