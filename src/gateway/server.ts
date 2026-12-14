import http from 'node:http';
import https from 'node:https';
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
import { PluginManager } from '../plugins.js';
import { handlePluginRoutes } from './routes/plugins.js';
import { handleOpenAICompatRoutes } from './routes/openaiCompat.js';
import { detectSandboxBackend } from '../skills/sandbox.js';
import {
  authenticateRequestAsync,
  FixedWindowRateLimiter,
  getRequiredRole,
  hasRole,
  JwksKeyCache,
  resolveClientIp,
  type AuthenticatedUser,
  type GatewayAuthConfig
} from './auth.js';
import {
  assertProductionPreflight,
  formatPrometheusMetrics,
  isProductionMode
} from './production.js';
import { TenantRegistry } from './tenantManager.js';
import {
  RedisLockStore,
  RedisRateLimitStore,
  type DistributedLockStore,
  type RateLimitStore
} from './distributedState.js';
import { createSecretProvider, type CompositeSecretProvider } from '../utils/secretProvider.js';
import { createLogger } from '../utils/logger.js';

const gatewayLog = createLogger('Gateway');

function loadPemInput(input?: string | Buffer): string | Buffer | undefined {
  if (!input) return undefined;
  if (Buffer.isBuffer(input)) return input;
  const trimmed = String(input).trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('-----BEGIN ')) return trimmed;
  return fs.readFileSync(path.resolve(trimmed));
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIRS = [
  path.join(__dirname, 'public'),
  path.resolve(__dirname, '../../src/gateway/public')
];

/**
 * Start the OMega HTTP and SSE Server
 */
export async function startGateway(options: Record<string, any> = {}) {
  const secretProvider: CompositeSecretProvider =
    options.secretProvider ||
    createSecretProvider(options.secrets || {});
  if (secretProvider.providers.some((p) => p.name !== 'env')) {
    await secretProvider.reloadIntoEnv().catch(() => {});
  }

  const config = loadConfig(options);
  const agent = new OMAgent(config);
  await agent.init();
  agent.startWatching();

  const port = options.port ?? config.gateway?.port ?? 3000;
  const host = options.host || config.gateway?.host || '127.0.0.1';
  const redisUrl = String(
    options.redisUrl || (config.gateway as Record<string, any>)?.redisUrl || process.env.OM_REDIS_URL || ''
  ).trim();
  const rateLimitStore: RateLimitStore | null =
    options.rateLimitStore || (redisUrl ? new RedisRateLimitStore(redisUrl) : null);
  const lockStore: DistributedLockStore | null =
    options.lockStore || (redisUrl ? new RedisLockStore(redisUrl) : null);

  const sessionManager = new SessionManager(agent, { lockStore });
  const sseClients = new Set<{ res: http.ServerResponse; ownerId: string }>();
  const pluginManager = new PluginManager(config.memoryDir);
  pluginManager.syncInitialState(agent);

  const isLocalHostBind = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const persistConfig = options.persistConfig ?? (path.resolve(config.workspaceDir) === path.resolve(config.rootDir));
  const explicitToken = options.authToken || config.gateway?.authToken || process.env.OM_GATEWAY_TOKEN || '';
  const isEphemeralToken = !explicitToken;
  const authToken = explicitToken || crypto.randomBytes(24).toString('hex');
  const allowSkillCreation = Boolean(options.allowSkillCreation ?? config.gateway?.allowSkillCreation ?? false);
  const trustProxy = Boolean(
    options.trustProxy ?? (config.gateway as Record<string, any>)?.trustProxy ?? (process.env.OM_TRUST_PROXY === 'true')
  );
  const publicMetrics = Boolean(
    options.publicMetrics ?? (config.gateway as Record<string, any>)?.publicMetrics ?? (process.env.OM_METRICS_PUBLIC === 'true')
  );
  const authConfig: GatewayAuthConfig = {
    mode: 'local',
    ...config.gateway?.auth,
    ...options.auth
  };
  const isMultiUser = authConfig.mode === 'multiuser';
  const productionMode = isProductionMode(options, config);

  if (productionMode) {
    try {
      const preflight = assertProductionPreflight({
        host,
        config,
        authConfig,
        isEphemeralToken,
        sandboxBackend: options.sandboxBackend
      });
      for (const w of preflight.warnings) {
        gatewayLog.warn(w);
      }
    } catch (err) {
      await agent.close?.().catch(() => {});
      throw err;
    }
  }

  const jwksUri = authConfig.jwksUri || process.env.OM_JWKS_URI || '';
  const jwksCache = jwksUri ? new JwksKeyCache(jwksUri, authConfig.jwksCacheTtlMs) : null;
  const apiRateLimiter = new FixedWindowRateLimiter(
    Number(options.rateLimitPerMinute ?? (config.gateway as Record<string, any>)?.rateLimitPerMinute ?? 300),
    60_000,
    rateLimitStore
  );
  const startedAtMs = Date.now();
  let isShuttingDown = false;
  const httpRequestCounts = new Map<string, number>();

  const rawTls = options.tls || (config.gateway as Record<string, any>)?.tls || {};
  const tlsCert = loadPemInput(rawTls.cert || process.env.OM_TLS_CERT);
  const tlsKey = loadPemInput(rawTls.key || process.env.OM_TLS_KEY);
  const tlsCa = loadPemInput(rawTls.ca || process.env.OM_TLS_CA);
  const tlsEnabled = Boolean(tlsCert && tlsKey);
  const mtlsEnabled = Boolean(
    tlsEnabled && (rawTls.mtls === true || rawTls.requestCert === true || process.env.OM_TLS_MTLS === 'true' || tlsCa)
  );
  const protocol = tlsEnabled ? 'https' : 'http';

  const getAllowedOrigins = (): string[] => {
    if (Array.isArray(config.gateway?.allowedOrigins)) {
      return config.gateway.allowedOrigins;
    }
    if (Array.isArray(config.gateway?.corsOrigins)) {
      return config.gateway.corsOrigins;
    }
    const addr = server?.address();
    const activePort = typeof addr === 'object' && addr ? addr.port : port;
    return [`${protocol}://127.0.0.1:${activePort}`, `${protocol}://localhost:${activePort}`];
  };

  const broadcastSSE = (eventName: string, dataObj: any, targetOwnerId?: string) => {
    const payload = JSON.stringify(dataObj);
    for (const client of sseClients) {
      if (isMultiUser && targetOwnerId && client.ownerId !== targetOwnerId) {
        continue;
      }
      try {
        client.res.write(`event: ${eventName}\ndata: ${payload}\n\n`);
      } catch (_: any) {
        sseClients.delete(client);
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

  const tenantRegistry = isMultiUser
    ? new TenantRegistry({
        baseAgent: agent,
        tenantsRootDir: authConfig.tenantsRootDir,
        idleTtlMs: authConfig.tenantIdleTtlMs,
        confirmHandler: gatewayConfirmHandler,
        lockStore,
        onActivity: (ownerId, entry) => broadcastSSE('activity', entry, ownerId)
      })
    : null;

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

  const server: http.Server | https.Server = tlsEnabled
    ? https.createServer(
        {
          cert: tlsCert,
          key: tlsKey,
          ...(tlsCa ? { ca: tlsCa } : {}),
          ...(mtlsEnabled
            ? {
                requestCert: true,
                rejectUnauthorized: rawTls.rejectUnauthorized !== false
              }
            : {})
        },
        requestListener
      )
    : http.createServer(requestListener);

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const reqStartMs = Date.now();
    const rawReqId = req.headers['x-request-id'];
    const incomingReqId = typeof rawReqId === 'string' ? rawReqId.trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 128) : '';
    const requestId = incomingReqId || crypto.randomUUID();
    res.setHeader('X-Request-Id', requestId);

    res.on('finish', () => {
      const key = `${req.method || 'GET'}:${res.statusCode || 200}`;
      httpRequestCounts.set(key, (httpRequestCounts.get(key) || 0) + 1);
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
    if (tlsEnabled || (trustProxy && String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https')) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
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

    // --- Unauthenticated Operational Probes ---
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

    if (pathname === '/readyz' && req.method === 'GET') {
      const sbMode = agent.config.security?.sandbox?.mode || 'auto';
      const sbBackend = options.sandboxBackend ?? detectSandboxBackend(sbMode);
      const sandboxOk = agent.config.security?.sandbox?.strict !== true || sbBackend !== 'none';
      const providerOk = Boolean(agent.provider);
      const ready = !isShuttingDown && sandboxOk && providerOk;
      res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          status: ready ? 'ready' : 'not_ready',
          checks: {
            draining: isShuttingDown,
            provider: providerOk,
            sandbox: sandboxOk,
            sandboxBackend: sbBackend
          },
          timestamp: new Date().toISOString()
        })
      );
      return;
    }

    const isMetricsRoute = pathname === '/metrics' && req.method === 'GET';
    const isProtectedApi =
      pathname.startsWith('/api/') ||
      pathname.startsWith('/v1/') ||
      (isMetricsRoute && !publicMetrics);

    if (isShuttingDown && (isProtectedApi || isMetricsRoute)) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '5' });
      res.end(JSON.stringify({ error: 'Service Unavailable: Gateway is shutting down' }));
      return;
    }

    // Authenticate first on protected routes so rate limiting can key by authenticated user behind proxies
    let authUser: AuthenticatedUser | null = null;
    let reqAgent = agent;
    let reqSessionManager = sessionManager;

    if (isProtectedApi) {
      authUser = await authenticateRequestAsync(req, url, authConfig, authToken, jwksCache);
      const rateLimitKey = authUser
        ? `user:${authUser.id}`
        : `ip:${resolveClientIp(req, trustProxy)}`;
      const rl = await apiRateLimiter.checkAsync(rateLimitKey);
      if (!rl.allowed) {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Retry-After': String(rl.retryAfterSec)
        });
        res.end(JSON.stringify({ error: 'Too Many Requests: rate limit exceeded.' }));
        return;
      }

      if (!authUser) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized: Valid Bearer token required' }));
        return;
      }

      const requiredRole = getRequiredRole(pathname, req.method || 'GET');
      if (!hasRole(authUser.role, requiredRole)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: `Forbidden: Role '${authUser.role}' lacks '${requiredRole}' permission`
          })
        );
        return;
      }

      // Isolate per-tenant memoryDir, workspaceDir, and sessions in multiuser mode
      if (isMultiUser && tenantRegistry) {
        const tenant = await tenantRegistry.getOrCreate(authUser.id);
        reqAgent = tenant.agent;
        reqSessionManager = tenant.sessionManager;
      }
    }

    // --- Admin Hot-Reload Secrets Endpoint (KMS / Vault / Mounted Dir) ---
    if (pathname === '/api/admin/secrets/reload' && req.method === 'POST') {
      const result = await secretProvider.reloadIntoEnv();
      agent.audit?.append(
        'security_event',
        {
          action: 'secrets_reloaded',
          updatedKeys: result.updated,
          sources: result.sources,
          errorCount: result.errors.length
        },
        { ownerId: authUser?.id || 'local' }
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, ...result }));
      return;
    }

    // --- Prometheus /metrics Endpoint ---
    if (isMetricsRoute) {
      let costUsdTotal: number | undefined;
      try {
        const summary = agent.audit?.getCostSummary?.();
        if (summary && typeof summary.costUsd === 'number') {
          costUsdTotal = summary.costUsd;
        }
      } catch {
        // Best-effort cost metric
      }
      const body = formatPrometheusMetrics({
        uptimeSec: (Date.now() - startedAtMs) / 1000,
        shuttingDown: isShuttingDown,
        activeSessions: sessionManager.sessions.size + (tenantRegistry?.getActiveSessionCount() || 0),
        activeTenants: tenantRegistry?.size || 0,
        sseClients: sseClients.size,
        httpRequests: httpRequestCounts,
        usage: agent.usageStats || { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 },
        costUsdTotal,
        routerStats: agent.router?.getStats?.()
      });
      res.writeHead(200, {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(body);
      return;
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
        authMode: authConfig.mode || 'local',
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
      const ownerId = authUser?.id || 'local';
      const sseClient = { res, ownerId };
      sseClients.add(sseClient);
      // Replay any pending approvals immediately so reconnects never miss an active HITL prompt
      for (const pendingPayload of approvals.getPending(isMultiUser ? ownerId : undefined)) {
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
            sseClients.delete(sseClient);
          }
        }
      }, 15000);
      eventsHeartbeat.unref?.();
      req.on('close', () => {
        clearInterval(eventsHeartbeat);
        sseClients.delete(sseClient);
      });
      return;
    }

    // 2. GET /api/skills
    if (pathname === '/api/skills' && req.method === 'GET') {
      const skillsDir = agent.config.skillsDir;
      const resolveAddedAt = (s: any): number => {
        if (typeof s.addedAt === 'number' && Number.isFinite(s.addedAt)) return s.addedAt;
        if (skillsDir && s.source !== 'builtin' && s.source !== 'mcp') {
          const candidates = [
            s.filePath,
            s.dir ? path.join(s.dir, 'SKILL.md') : null,
            path.join(skillsDir, s.name, 'SKILL.md'),
            path.join(skillsDir, `${s.name}.js`),
            path.join(skillsDir, `${s.name}.mjs`),
            path.join(skillsDir, `${s.name}.cjs`)
          ].filter((p): p is string => typeof p === 'string' && p.length > 0);
          for (const p of candidates) {
            try {
              if (fs.existsSync(p)) {
                const st = fs.statSync(p);
                return st.mtimeMs || st.birthtimeMs || 0;
              }
            } catch {
              // ignore stat error
            }
          }
        }
        return 0;
      };
      const skills = agent.skills.list().map((s, idx) => ({
        name: s.name,
        description: s.description,
        parameters: s.parameters,
        type: s.type || 'function',
        source: s.source || 'builtin',
        references: s.references || [],
        triggers: s.triggers || [],
        addedAt: resolveAddedAt(s),
        orderIndex: idx
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ skills }, null, 2));
      return;
    }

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
        const streamOwnerId = authUser?.id || 'local';
        const removeApprovalListener = approvals.addListener((evName, evPayload, evOwnerId) => {
          if (isMultiUser && evOwnerId && evOwnerId !== streamOwnerId) return;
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
      const targetSessionId = typeof data.sessionId === 'string' && data.sessionId.trim()
        ? data.sessionId.trim()
        : undefined;
      const aborted = reqSessionManager.abortSession(targetSessionId, 'Stopped by user');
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

    // 6b. POST /api/chat/abort (Abort active agent run)
    if (pathname === '/api/chat/abort' && req.method === 'POST') {
      const data: Record<string, any> | null = await readJsonBody(req, res);
      if (!data) return;
      const targetSessionId = data.sessionId || req.headers['x-session-id'];
      const targetAgent = reqSessionManager.getAgent(targetSessionId);
      const aborted = targetAgent.abort(data.reason || 'Aborted via Gateway');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, aborted }));
      return;
    }

    // 6c. POST /api/chat/steer (Inject live mid-run steering directive)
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

    // 6h. Workspace Snapshots & Rollback (/api/snapshots)
    if (pathname === '/api/snapshots' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, snapshots: reqAgent.snapshots.listRuns() }, null, 2));
      return;
    }

    const snapDiffMatch = pathname.match(/^\/api\/snapshots\/([^/]+)\/diff$/);
    if (snapDiffMatch && req.method === 'GET') {
      const runId = decodeURIComponent(snapDiffMatch[1]);
      const diff = reqAgent.snapshots.diff(runId);
      res.writeHead(diff ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(diff ? { success: true, ...diff } : { success: false, error: 'Snapshot not found' }, null, 2));
      return;
    }

    const snapRollbackMatch = pathname.match(/^\/api\/snapshots\/([^/]+)\/rollback$/);
    if (snapRollbackMatch && req.method === 'POST') {
      const runId = decodeURIComponent(snapRollbackMatch[1]);
      const rb = reqAgent.snapshots.rollback(runId);
      res.writeHead(rb.success ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rb, null, 2));
      return;
    }

    // 6h-2. Workspace Maintenance: inspect & clear .om_snapshots and .om-worktrees
    if (pathname === '/api/workspace/artifacts' && req.method === 'GET') {
      const snapshotsCount = reqAgent.snapshots.listRuns().length;
      const worktreesCount = typeof reqAgent.git?.listWorktreeDirs === 'function'
        ? reqAgent.git.listWorktreeDirs().length
        : 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, snapshotsCount, worktreesCount }, null, 2));
      return;
    }

    if (pathname === '/api/workspace/cleanup' && req.method === 'POST') {
      const data: Record<string, any> = (await readJsonBody(req, res)) || {};
      const clearSnapshots = data.snapshots !== false;
      const clearWorktrees = data.worktrees !== false;
      const snapRes = clearSnapshots ? reqAgent.snapshots.clearAll() : { removedSnapshots: 0 };
      const wtRes = clearWorktrees && typeof reqAgent.git?.clearWorktrees === 'function'
        ? reqAgent.git.clearWorktrees()
        : { removedWorktrees: 0, prunedBranches: 0 };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        removedSnapshots: snapRes.removedSnapshots,
        removedWorktrees: wtRes.removedWorktrees,
        prunedBranches: wtRes.prunedBranches
      }, null, 2));
      return;
    }

    // 8-13. Provider, Model, and System Prompt / Temperature routes
    if (await handleConfigRoutes({ req, res, pathname, url, agent: reqAgent, sessionManager: reqSessionManager, persistConfig })) {
      return;
    }

    // 14. GET /api/skills/:skillName/references/:refName (Read workflow runbook reference)
    if (pathname.startsWith('/api/skills/') && pathname.includes('/references/') && req.method === 'GET') {
      try {
        const parts = pathname.replace('/api/skills/', '').split('/references/');
        const skillName = path.basename(parts[0]);
        const refName = path.basename(parts[1]);

        if (!/^[a-zA-Z0-9_.-]+$/.test(skillName) || !/^[a-zA-Z0-9_.-]+$/.test(refName)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Invalid skill or reference filename' }));
          return;
        }

        const refPath = path.resolve(agent.config.skillsDir, skillName, 'references', refName);
        const rel = path.relative(agent.config.skillsDir, refPath);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Access Denied' }));
          return;
        }

        if (fs.existsSync(refPath) && fs.statSync(refPath).isFile()) {
          const content = fs.readFileSync(refPath, 'utf8');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            skill: skillName,
            reference: refName,
            content
          }));
        } else {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: `Reference '${refName}' not found for skill '${skillName}'` }));
        }
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
      return;
    }

    // 15. POST /api/skills/create (Interactively scaffold and register new skill - disabled by default)
    if (pathname === '/api/skills/create' && req.method === 'POST') {
      if (!allowSkillCreation) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: false,
          error: 'Skill creation via API is disabled by default. Enable gateway.allowSkillCreation in om.config.json to allow it.'
        }));
        return;
      }
      const data: Record<string, any> | null = await readJsonBody(req, res);
      if (!data) return;
      try {
        const { type, name, description, prompt, triggers, code } = data;
        if (!name || !/^[a-zA-Z0-9_-]+$/.test(name.trim())) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Valid skill name (letters, numbers, hyphens) is required' }));
          return;
        }

        const cleanName = name.trim().toLowerCase();
        const cleanDesc = (description || `Custom ${type || 'workflow'} skill ${cleanName}`).trim();
        const skillsDir = agent.config.skillsDir;
        if (!fs.existsSync(skillsDir)) {
          fs.mkdirSync(skillsDir, { recursive: true });
        }

        let createdPath = '';
        if (type === 'tool') {
          // JavaScript executable tool
          const toolFile = path.join(skillsDir, `${cleanName}.js`);
          const toolCode = code && code.trim() ? code.trim() : `export const skill = {
  name: '${cleanName}',
  description: ${JSON.stringify(cleanDesc)},
  parameters: {
    type: 'object',
    properties: {
      input: { type: 'string', description: 'Task input parameter' }
    }
  },
  async execute(args, context) {
    return {
      success: true,
      message: 'Executed ${cleanName} successfully',
      args
    };
  }
};
`;
          fs.writeFileSync(toolFile, toolCode, 'utf8');
          createdPath = toolFile;
        } else {
          // Workflow directive (SKILL.md)
          const skillFolder = path.join(skillsDir, cleanName);
          if (!fs.existsSync(skillFolder)) {
            fs.mkdirSync(skillFolder, { recursive: true });
          }
          const cleanTriggers = Array.isArray(triggers) && triggers.length > 0 ? triggers : ['user', 'model'];
          const skillMdFile = path.join(skillFolder, 'SKILL.md');
          const mdContent = `---
name: ${cleanName}
description: ${cleanDesc}
disable-model-invocation: true
triggers: [${cleanTriggers.join(', ')}]
---

${prompt && prompt.trim() ? prompt.trim() : `Execute procedure for ${cleanName}. Be concise, practical, and clear.`}
`;
          fs.writeFileSync(skillMdFile, mdContent, 'utf8');
          createdPath = skillMdFile;
        }

        // Reload skills registry immediately
        await agent.skills.loadFromDirectory(skillsDir);
        agent._emitConfigUpdate();

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          name: cleanName,
          type: type || 'workflow',
          path: createdPath,
          message: `Skill '${cleanName}' created and registered successfully`
        }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
      return;
    }

    // GET /api/audit & GET /api/audit/costs (Tamper-evident audit ledger & cost summary)
    if (pathname === '/api/audit' && req.method === 'GET') {
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 100)));
      const type = url.searchParams.get('type') as any;
      const sessionId = url.searchParams.get('sessionId') || undefined;
      const daemonId = url.searchParams.get('daemonId') || undefined;
      const ownerFilter = isMultiUser && authUser?.role !== 'admin' ? authUser?.id : (url.searchParams.get('ownerId') || undefined);
      const ledger = reqAgent.audit;
      const entries = ledger.query({
        ownerId: ownerFilter,
        sessionId,
        daemonId,
        type: type || undefined,
        limit
      });
      const chain = ledger.verifyChain();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ chain, count: entries.length, entries }));
      return;
    }

    if (pathname === '/api/audit/costs' && req.method === 'GET') {
      const sessionId = url.searchParams.get('sessionId') || undefined;
      const daemonId = url.searchParams.get('daemonId') || undefined;
      const since = url.searchParams.get('since') || undefined;
      const ownerFilter = isMultiUser && authUser?.role !== 'admin' ? authUser?.id : (url.searchParams.get('ownerId') || undefined);
      const summary = reqAgent.audit.getCostSummary({ ownerId: ownerFilter, sessionId, daemonId, since });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(summary));
      return;
    }

    if (pathname === '/api/audit' && req.method === 'DELETE') {
      const result = reqAgent.audit.clear();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, ...result }));
      return;
    }

    if (pathname === '/api/bug-reports' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, res);
        if (!body) return;
        const category = String(body.category || '').trim().slice(0, 64);
        const description = String(body.description || '').trim().slice(0, 2000);
        if (!category || !description) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Category and description are required.' }));
          return;
        }
        const id = `bug_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const entry = {
          id,
          timestamp: new Date().toISOString(),
          category,
          description,
          provider: reqAgent.config.provider,
          model: reqAgent.config.model,
          ownerId: authUser?.id || 'local'
        };
        const memDir = reqAgent.config.memoryDir || path.join(process.cwd(), 'memory');
        fs.mkdirSync(memDir, { recursive: true });
        fs.appendFileSync(path.join(memDir, 'bug-reports.jsonl'), JSON.stringify(entry) + '\n', 'utf8');

        const title = encodeURIComponent(`[Bug] ${category}: ${description.slice(0, 60)}`);
        const issueBody = encodeURIComponent(
          `**Category:** ${category}\n**Provider / Model:** ${reqAgent.config.provider} / ${reqAgent.config.model}\n\n**What happened:**\n${description}\n`
        );
        const githubIssueUrl = `https://github.com/code10/OMega/issues/new?title=${title}&body=${issueBody}`;

        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, id, githubIssueUrl }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err?.message || 'Failed to save bug report' }));
      }
      return;
    }

    // --- Static Web Dashboard Files ---
    if (!isMultiUser && (pathname === '/' || pathname === '/index.html') && isEphemeralToken && isLocalHostBind && !reqOrigin) {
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
      // 1. Close SSE streams so clients reconnect elsewhere
      for (const client of sseClients) {
        try {
          client.res.end();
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

      // 4. Drain & close isolated tenant runtimes and root agent
      if (tenantRegistry) {
        await tenantRegistry.drainAndClose(Math.min(timeoutMs, 15_000));
      }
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
      if (tenantRegistry) {
        void tenantRegistry.drainAndClose(5_000).catch(() => {});
      }
      agent.close?.().catch(() => {});
    }
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const url = `${protocol}://${host}:${actualPort}`;
      console.log(`\n[OMega] Running live at: \x1b[36m${url}\x1b[0m${mtlsEnabled ? ' (mTLS enabled)' : tlsEnabled ? ' (TLS enabled)' : ''}`);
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
