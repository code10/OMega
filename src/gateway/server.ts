import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OMAgent } from '../agent.js';
import { loadConfig, saveConfigPatch, PACKAGE_VERSION } from '../config.js';
import { SessionManager } from './sessionManager.js';
import { readJsonBody, serveStatic, resolveHtmlIncludes } from './httpUtils.js';
import { ApprovalManager } from './approvals.js';
import { handleMemoryRoutes } from './routes/memory.js';
import { handleSessionRoutes } from './routes/sessions.js';
import { handleGitRoutes } from './routes/git.js';
import { handleConfigRoutes } from './routes/config.js';
import { handleSkillRoutes } from './routes/skills.js';
import { handleOpsRoutes } from './routes/ops.js';
import { PluginManager } from '../plugins.js';
import { handlePluginRoutes } from './routes/plugins.js';
import { handleOpenAICompatRoutes } from './routes/openaiCompat.js';
import { detectSandboxBackend } from '../skills/sandbox.js';
import {
  authenticateLocalRequest,
  FixedWindowRateLimiter,
  resolveClientIp,
  type AuthenticatedUser
} from './auth.js';
import { createLogger } from '../utils/logger.js';

const gatewayLog = createLogger('Gateway');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIRS = [
  path.join(__dirname, 'public'),
  path.resolve(__dirname, '../../src/gateway/public')
];

/**
 * Start the OMega Local HTTP and SSE Web Gateway
 */
export async function startGateway(options: Record<string, any> = {}) {
  const config = loadConfig(options);
  const agent = new OMAgent(config);
  await agent.init();
  agent.startWatching();

  const port = options.port ?? config.gateway?.port ?? 3000;
  const host = options.host || config.gateway?.host || '127.0.0.1';

  const sessionManager = new SessionManager(agent);
  const sseClients = new Set<http.ServerResponse>();
  const pluginManager = new PluginManager(config.memoryDir);
  pluginManager.syncInitialState(agent);

  const isLocalHostBind = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const persistConfig = options.persistConfig ?? (path.resolve(config.workspaceDir) === path.resolve(config.rootDir));
  const explicitToken = options.authToken || config.gateway?.authToken || process.env.OM_GATEWAY_TOKEN || '';
  const isEphemeralToken = !explicitToken;
  const authToken = explicitToken || crypto.randomBytes(24).toString('hex');
  const allowSkillCreation = Boolean(options.allowSkillCreation ?? config.gateway?.allowSkillCreation ?? false);

  const apiRateLimiter = new FixedWindowRateLimiter(
    Number(options.rateLimitPerMinute ?? (config.gateway as Record<string, any>)?.rateLimitPerMinute ?? 300),
    60_000
  );
  const startedAtMs = Date.now();
  let isShuttingDown = false;

  const getAllowedOrigins = (): string[] => {
    if (Array.isArray(config.gateway?.allowedOrigins)) {
      return config.gateway.allowedOrigins;
    }
    if (Array.isArray(config.gateway?.corsOrigins)) {
      return config.gateway.corsOrigins;
    }
    const addr = server?.address();
    const activePort = typeof addr === 'object' && addr ? addr.port : port;
    return [`http://127.0.0.1:${activePort}`, `http://localhost:${activePort}`];
  };

  const broadcastSSE = (eventName: string, dataObj: any) => {
    const payload = JSON.stringify(dataObj);
    for (const clientRes of sseClients) {
      try {
        clientRes.write(`event: ${eventName}\ndata: ${payload}\n\n`);
      } catch (_: any) {
        sseClients.delete(clientRes);
      }
    }
  };

  agent.on('activity', (entry) => {
    broadcastSSE('activity', entry);
  });

  // Bridge interactive tool/shell confirmation into SSE + POST /api/approvals/:id
  const approvals = new ApprovalManager(
    broadcastSSE,
    (toolName: string, rule?: { commandPrefix?: string }) => {
      const sec = (agent.config.security = agent.config.security || {});
      if (toolName === 'exec_command' && rule?.commandPrefix) {
        sec.commandRules = sec.commandRules || { allow: [], deny: [] };
        const allowList = Array.isArray(sec.commandRules.allow) ? sec.commandRules.allow : [];
        if (!allowList.includes(rule.commandPrefix)) {
          allowList.push(rule.commandPrefix);
        }
        sec.commandRules.allow = allowList;
      } else {
        if (Array.isArray(sec.requireConfirmationForTools)) {
          sec.requireConfirmationForTools = sec.requireConfirmationForTools.filter((t: string) => t !== toolName);
        }
        if (toolName === 'exec_command') {
          sec.requireConfirmationForShell = false;
        }
      }
      if (persistConfig) {
        saveConfigPatch({ security: sec }, agent.config.rootDir);
      }
    },
    () => agent.config.security?.commandRules || { allow: [], deny: [] },
    agent.audit
  );
  const gatewayConfirmHandler = approvals.createConfirmHandler() as (info: Record<string, any>) => Promise<boolean>;
  agent.confirmCommand = gatewayConfirmHandler;
  agent.options.confirmCommand = gatewayConfirmHandler;

  agent.on('config_updated', (data) => {
    const payloadObj = {
      name: 'OMega',
      version: agent.config.version || PACKAGE_VERSION,
      provider: data.provider,
      model: data.model,
      target: agent._getTarget(data.provider),
      skillsCount: data.skillsCount,
      skills: data.skills.map((s: any) => ({
        name: s.name,
        description: s.description,
        parameters: s.parameters,
        type: s.type || 'function',
        references: s.references || [],
        triggers: s.triggers || []
      })),
      sessionId: agent.sessionId,
      memoryDir: agent.config.memoryDir,
      workspaceDir: agent.config.workspaceDir,
      timestamp: new Date().toISOString()
    };
    broadcastSSE('config_updated', payloadObj);
  });

  const requestListener = (req: http.IncomingMessage, res: http.ServerResponse) => {
    void handleRequest(req, res).catch((err: any) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err?.message || 'Internal Server Error' }));
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  };

  const server: http.Server = http.createServer(requestListener);

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const reqStartMs = Date.now();
    const rawReqId = req.headers['x-request-id'];
    const incomingReqId = typeof rawReqId === 'string' ? rawReqId.trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 128) : '';
    const requestId = incomingReqId || crypto.randomUUID();
    res.setHeader('X-Request-Id', requestId);

    res.on('finish', () => {
      if (process.env.OM_LOG_FORMAT === 'json') {
        gatewayLog.info('http_request', {
          requestId,
          method: req.method || 'GET',
          path: (req.url || '/').split('?')[0],
          status: res.statusCode || 200,
          durationMs: Date.now() - reqStartMs
        });
      }
    });

    const reqOrigin = req.headers.origin;
    const allowedOrigins = getAllowedOrigins();
    const isOriginAllowed = !reqOrigin || allowedOrigins.includes('*') || allowedOrigins.includes(reqOrigin);

    if (reqOrigin && !isOriginAllowed) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden: Origin not allowed' }));
      return;
    }

    if (reqOrigin) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Session-Id, X-Request-Id');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
    );

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    // --- Unauthenticated Health Probe ---
    if (pathname === '/healthz' && req.method === 'GET') {
      const code = isShuttingDown ? 503 : 200;
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          status: isShuttingDown ? 'draining' : 'ok',
          uptimeSec: Math.round((Date.now() - startedAtMs) / 1000),
          timestamp: new Date().toISOString()
        })
      );
      return;
    }

    const isProtectedApi = pathname.startsWith('/api/') || pathname.startsWith('/v1/');

    if (isShuttingDown && isProtectedApi) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '5' });
      res.end(JSON.stringify({ error: 'Service Unavailable: Gateway is shutting down' }));
      return;
    }

    let authUser: AuthenticatedUser | null = null;
    const reqAgent = agent;
    const reqSessionManager = sessionManager;

    if (isProtectedApi) {
      const rl = apiRateLimiter.check(`ip:${resolveClientIp(req)}`);
      if (!rl.allowed) {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Retry-After': String(rl.retryAfterSec)
        });
        res.end(JSON.stringify({ error: 'Too Many Requests: rate limit exceeded.' }));
        return;
      }

      authUser = authenticateLocalRequest(req, url, authToken);
      if (!authUser) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized: Valid Bearer token required' }));
        return;
      }
    }

    // --- OpenAI-Compatible /v1 Gateway Endpoints ---
    if (pathname.startsWith('/v1/')) {
      if (await handleOpenAICompatRoutes({ req, res, pathname, agent: reqAgent, sessionManager: reqSessionManager })) {
        return;
      }
    }

    // --- API Endpoints ---

    // 1. GET /api/status
    if (pathname === '/api/status' && req.method === 'GET') {
      const activeAgent = reqSessionManager.getAgent();
      const skills = activeAgent.skills.list();
      const status = {
        name: 'OMega',
        version: activeAgent.config.version || PACKAGE_VERSION,
        provider: activeAgent.config.provider,
        model: activeAgent.config.model,
        target: activeAgent._getTarget(),
        skillsCount: skills.length,
        sessionId: activeAgent.sessionId,
        activeSessions: reqSessionManager.sessions.size,
        memoryDir: activeAgent.config.memoryDir,
        workspaceDir: activeAgent.config.workspaceDir,
        vectorStats: activeAgent.memory.getVectorStats(),
        routingStats: activeAgent.router?.getStats(),
        usageStats: activeAgent.usageStats,
        contextUsage: typeof activeAgent.getContextUsage === 'function' ? activeAgent.getContextUsage() : undefined,
        authMode: 'local',
        user: authUser,
        timestamp: new Date().toISOString()
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(status, null, 2));
      return;
    }

    // 1b. GET /api/events (Real-time SSE stream for live provider, approvals & skills updates)
    if (pathname === '/api/events' && req.method === 'GET') {
      req.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.flushHeaders?.();
      res.write(': connected\n\n');
      sseClients.add(res);
      // Replay any pending approvals immediately so reconnects never miss an active HITL prompt
      for (const pendingPayload of approvals.getPending()) {
        try {
          res.write(`event: approval_required\ndata: ${JSON.stringify(pendingPayload)}\n\n`);
        } catch (_) {}
      }
      const eventsHeartbeat = setInterval(() => {
        if (!res.writableEnded) {
          try {
            res.write(': keep-alive\n\n');
          } catch (_) {
            clearInterval(eventsHeartbeat);
            sseClients.delete(res);
          }
        }
      }, 15000);
      eventsHeartbeat.unref?.();
      req.on('close', () => {
        clearInterval(eventsHeartbeat);
        sseClients.delete(res);
      });
      return;
    }

    // 2. GET /api/skills (+ references/create routes handled by handleSkillRoutes)
    if (await handleSkillRoutes({ req, res, pathname, agent, allowSkillCreation })) return;

    // 3. Memory Routes (/api/memory*)
    if (await handleMemoryRoutes({ req, res, pathname, url, agent: reqAgent })) return;

    // 3b. Git Routes (/api/git/status, /api/git/diff)
    if (await handleGitRoutes({ req, res, pathname, url, agent: reqAgent })) return;

    // 3c-2. Plugins Routes (/api/plugins*)
    if (await handlePluginRoutes({ req, res, pathname, agent: reqAgent, pluginManager })) return;

    // 3d. GET /api/activity (Live activity trace history & router stats)
    if (pathname === '/api/activity' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        activities: reqAgent.activityLog || [],
        routingStats: reqAgent.router?.getStats() || {}
      }));
      return;
    }

    // 5. POST /api/chat/stream (Server-Sent Events)
    if (pathname === '/api/chat/stream' && req.method === 'POST') {
      const data: Record<string, any> | null = await readJsonBody(req, res);
      if (!data) return;
      const { prompt, attachments, responseFormat, effort, worktree, temperature, provider: reqProvider, model: reqModel } = data;
      const parsedEffort = effort === 'low' || effort === 'medium' || effort === 'high' ? effort : undefined;
      const parsedTemp = temperature !== undefined ? Number(temperature) : undefined;
      const validTemp = parsedTemp !== undefined && Number.isFinite(parsedTemp) && parsedTemp >= 0 && parsedTemp <= 2 ? parsedTemp : undefined;
      const useWorktree = worktree === true;
      const targetSessionId = data.sessionId || req.headers['x-session-id'];
      if (!prompt) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'prompt is required' }));
        return;
      }

      req.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.flushHeaders?.();

      const sendEvent = (event: string, eventData: any) => {
        if (!res.writableEnded) {
          res.write(`event: ${event}\ndata: ${JSON.stringify(eventData)}\n\n`);
        }
      };

      const heartbeatTimer = setInterval(() => {
        if (!res.writableEnded) {
          res.write(': keep-alive\n\n');
        }
      }, 15000);
      heartbeatTimer.unref?.();

      await reqSessionManager.runExclusive(targetSessionId, async (sessionAgent: any) => {
        if (typeof reqProvider === 'string' && reqProvider.trim()) {
          const nextProv = reqProvider.trim();
          const nextMod = typeof reqModel === 'string' && reqModel.trim() ? reqModel.trim() : undefined;
          if (sessionAgent.config.provider !== nextProv || (nextMod && sessionAgent.config.model !== nextMod)) {
            sessionAgent.setProvider(nextProv, nextMod);
          }
        } else if (typeof reqModel === 'string' && reqModel.trim() && sessionAgent.config.model !== reqModel.trim()) {
          sessionAgent.setProvider(sessionAgent.config.provider, reqModel.trim());
        }
        const onStepStart = (d: any) => sendEvent('step_start', d);
        const onStatus = (d: any) => sendEvent('status', d);
        const onThought = (d: any) => sendEvent('thought', d);
        const onToken = (d: any) => sendEvent('token', d);
        const onToolStart = (d: any) => sendEvent('tool_start', d);
        const onToolEnd = (d: any) => sendEvent('tool_end', d);
        const onRetry = (d: any) => sendEvent('retry', d);
        const onFallback = (d: any) => sendEvent('fallback', d);
        const removeApprovalListener = approvals.addListener((evName, evPayload) => {
          sendEvent(evName, evPayload);
        });

        sessionAgent.on('step_start', onStepStart);
        sessionAgent.on('status', onStatus);
        sessionAgent.on('thought', onThought);
        sessionAgent.on('token', onToken);
        sessionAgent.on('tool_start', onToolStart);
        sessionAgent.on('tool_end', onToolEnd);
        sessionAgent.on('retry', onRetry);
        sessionAgent.on('fallback', onFallback);

        let finished = false;
        const streamAbort = new AbortController();

        const cleanup = () => {
          clearInterval(heartbeatTimer);
          removeApprovalListener();
          sessionAgent.off('step_start', onStepStart);
          sessionAgent.off('status', onStatus);
          sessionAgent.off('thought', onThought);
          sessionAgent.off('token', onToken);
          sessionAgent.off('tool_start', onToolStart);
          sessionAgent.off('tool_end', onToolEnd);
          sessionAgent.off('retry', onRetry);
          sessionAgent.off('fallback', onFallback);
        };

        req.on('close', () => {
          cleanup();
          if (!finished) {
            streamAbort.abort(new Error('Client disconnected'));
            sessionAgent.abort?.('Client disconnected');
          }
        });

        try {
          const result = await sessionAgent.run(prompt, {
            attachments,
            responseFormat,
            ...(parsedEffort ? { effort: parsedEffort } : {}),
            ...(validTemp !== undefined ? { temperature: validTemp } : {}),
            ...(useWorktree ? { worktree: true } : {}),
            ...(data.planMode === true ? { planMode: true } : {}),
            signal: streamAbort.signal,
            stream: true
          });
          finished = true;
          const donePayload =
            result && typeof result === 'object'
              ? {
                  ...result,
                  contextUsage: typeof sessionAgent.getContextUsage === 'function' ? sessionAgent.getContextUsage() : undefined
                }
              : result;
          sendEvent('done', donePayload);
        } catch (err: any) {
          finished = true;
          sendEvent('error', { error: err.message });
        } finally {
          finished = true;
          cleanup();
          res.end();
        }
      });
      return;
    }

    // 5b. POST /api/chat/stop (Abort active in-process chat run)
    if (pathname === '/api/chat/stop' && req.method === 'POST') {
      const data: Record<string, any> = (await readJsonBody(req, res)) || {};
      const rawSession = data.sessionId || req.headers['x-session-id'];
      const targetSessionId = typeof rawSession === 'string' && rawSession.trim()
        ? rawSession.trim()
        : undefined;
      const reason = typeof data.reason === 'string' && data.reason.trim() ? data.reason.trim() : 'Stopped by user';
      const aborted = reqSessionManager.abortSession(targetSessionId, reason);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, aborted }));
      return;
    }

    // 6. POST /api/chat (Standard JSON)
    if (pathname === '/api/chat' && req.method === 'POST') {
      const data: Record<string, any> | null = await readJsonBody(req, res);
      if (!data) return;
      const { prompt, attachments, responseFormat, effort, worktree, temperature, provider: reqProvider, model: reqModel } = data;
      const parsedEffort = effort === 'low' || effort === 'medium' || effort === 'high' ? effort : undefined;
      const parsedTemp = temperature !== undefined ? Number(temperature) : undefined;
      const validTemp = parsedTemp !== undefined && Number.isFinite(parsedTemp) && parsedTemp >= 0 && parsedTemp <= 2 ? parsedTemp : undefined;
      const useWorktree = worktree === true;
      const targetSessionId = data.sessionId || req.headers['x-session-id'];
      if (!prompt) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'prompt is required' }));
        return;
      }
      try {
        let chatFinished = false;
        const chatAbort = new AbortController();
        const result = await reqSessionManager.runExclusive(targetSessionId, (sessionAgent: any) => {
          if (typeof reqProvider === 'string' && reqProvider.trim()) {
            const nextProv = reqProvider.trim();
            const nextMod = typeof reqModel === 'string' && reqModel.trim() ? reqModel.trim() : undefined;
            if (sessionAgent.config.provider !== nextProv || (nextMod && sessionAgent.config.model !== nextMod)) {
              sessionAgent.setProvider(nextProv, nextMod);
            }
          } else if (typeof reqModel === 'string' && reqModel.trim() && sessionAgent.config.model !== reqModel.trim()) {
            sessionAgent.setProvider(sessionAgent.config.provider, reqModel.trim());
          }
          req.on('close', () => {
            if (!chatFinished) {
              chatAbort.abort(new Error('Client disconnected'));
              sessionAgent.abort?.('Client disconnected');
            }
          });
          return sessionAgent.run(prompt, {
            attachments,
            responseFormat,
            ...(parsedEffort ? { effort: parsedEffort } : {}),
            ...(validTemp !== undefined ? { temperature: validTemp } : {}),
            ...(useWorktree ? { worktree: true } : {}),
            ...(data.planMode === true ? { planMode: true } : {}),
            signal: chatAbort.signal
          });
        });
        chatFinished = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result, null, 2));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // 6b. POST /api/chat/steer (Inject live mid-run steering directive)
    if (pathname === '/api/chat/steer' && req.method === 'POST') {
      const data: Record<string, any> | null = await readJsonBody(req, res);
      if (!data) return;
      const targetSessionId = data.sessionId || req.headers['x-session-id'];
      const targetAgent = reqSessionManager.getAgent(targetSessionId);
      const queued = targetAgent.steer(data.instruction || data.message || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: queued, queued }));
      return;
    }

    // 6d. POST /api/approvals/:id (Resolve pending HITL tool/shell confirmation)
    const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)$/);
    if (approvalMatch && req.method === 'POST') {
      await approvals.handleResolve(req, res, decodeURIComponent(approvalMatch[1]), authUser?.id || 'local');
      return;
    }

    // 6e-6g & 7 & 7b: Session, Reset, Clear routes
    if (await handleSessionRoutes({ req, res, pathname, agent: reqAgent, sessionManager: reqSessionManager })) return;

    // 6h, 6h-2, audit, costs & bug reports
    if (await handleOpsRoutes({ req, res, pathname, url, agent: reqAgent, authUser })) return;

    // 8-13. Provider, Model, and System Prompt / Temperature routes
    if (await handleConfigRoutes({ req, res, pathname, url, agent: reqAgent, sessionManager: reqSessionManager, persistConfig })) {
      return;
    }

    // --- Static Web Dashboard Files ---
    if ((pathname === '/' || pathname === '/index.html') && isEphemeralToken && isLocalHostBind && !reqOrigin) {
      for (const dir of PUBLIC_DIRS) {
        const indexPath = path.join(dir, 'index.html');
        if (fs.existsSync(indexPath)) {
          const rawHtml = resolveHtmlIncludes(fs.readFileSync(indexPath, 'utf8'), PUBLIC_DIRS);
          const html = rawHtml.replace(
            '<head>',
            `<head>\n  <meta name="om-gateway-token" content="${authToken}">`
          );
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(html);
          return;
        }
      }
    }
    if (serveStatic(res, pathname, PUBLIC_DIRS)) return;

    // Default 404
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  };

  let shutdownPromise: Promise<void> | null = null;

  const shutdown = async (reason = 'shutdown', timeoutMs = 30_000): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    isShuttingDown = true;
    gatewayLog.info('gateway_shutdown_start', { reason, timeoutMs });

    shutdownPromise = (async () => {
      // 1. Close SSE streams
      for (const clientRes of sseClients) {
        try {
          clientRes.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();

      // 2. Stop accepting new HTTP connections
      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });

      // 3. Drain active in-flight session turns up to timeoutMs
      const activeLocks = [...sessionManager.locks.values()].map((p) => p.catch(() => {}));
      if (activeLocks.length > 0) {
        await Promise.race([
          Promise.all(activeLocks),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, timeoutMs);
            t.unref?.();
          })
        ]);
      }
      sessionManager.abortSession(undefined, `Gateway ${reason}`);

      // 4. Close root agent
      await agent.close?.().catch(() => {});
      gatewayLog.info('gateway_shutdown_complete', { reason });
    })();

    return shutdownPromise;
  };

  const onSigTerm = () => {
    void shutdown('SIGTERM').finally(() => {
      if (options.exitOnSignal !== false) process.exit(0);
    });
  };
  const onSigInt = () => {
    void shutdown('SIGINT').finally(() => {
      if (options.exitOnSignal !== false) process.exit(0);
    });
  };
  const registerSignals = options.registerSignalHandlers !== false && port !== 0;
  if (registerSignals) {
    process.once('SIGTERM', onSigTerm);
    process.once('SIGINT', onSigInt);
  }

  server.on('close', () => {
    if (registerSignals) {
      process.off('SIGTERM', onSigTerm);
      process.off('SIGINT', onSigInt);
    }
    if (!shutdownPromise) {
      agent.close?.().catch(() => {});
    }
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const url = `http://${host}:${actualPort}`;
      console.log(`\n[OMega] Running live at: \x1b[36m${url}\x1b[0m`);
      const sbMode = agent.config.security?.sandbox?.mode || 'auto';
      const sbBackend = options.sandboxBackend ?? detectSandboxBackend(sbMode);
      if (sbMode !== 'off' && sbBackend === 'none') {
        console.log(`\x1b[33m[OMega Security] Warning: No OS sandbox backend detected (sandboxBackend=none). Install bubblewrap (Linux) or set security.sandbox.strict=true to enforce isolation.\x1b[0m`);
      } else {
        console.log(`[OMega Security] Sandbox backend: \x1b[32m${sbBackend}\x1b[0m`);
      }
      if (isEphemeralToken) {
        console.log(`[OMega Security] Gateway token: \x1b[33m${authToken}\x1b[0m\n`);
      } else {
        console.log('');
      }
      if (
        port !== 0 &&
        agent.config.provider === 'local' &&
        typeof (agent.provider as any)?.warmup === 'function'
      ) {
        const lastLocalLabel =
          (agent.config.model && agent.config.model !== 'auto' ? agent.config.model : null) ||
          agent.config.providers?.local?.model ||
          'auto';
        console.log(`[OMega Local] Pre-warming last local model (${lastLocalLabel}) in background...`);
        (agent.provider as any).warmup()
          .then((resolvedId?: string) => {
            if (!isShuttingDown) {
              console.log(`[OMega Local] Model '${resolvedId || lastLocalLabel}' ready in memory.`);
            }
          })
          .catch(() => {});
      }
      resolve({ server, agent, url, port: actualPort, host, authToken, shutdown });
    });
  });
}
