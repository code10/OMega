import { detectSandboxBackend, type SandboxBackend, type SandboxMode } from '../skills/sandbox.js';
import type { GatewayAuthConfig } from './auth.js';

export interface ProductionPreflightInput {
  host: string;
  config: Record<string, any>;
  authConfig?: GatewayAuthConfig;
  isEphemeralToken?: boolean;
  sandboxBackend?: SandboxBackend;
}

export interface ProductionPreflightResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  sandboxBackend: SandboxBackend;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = String(host || '').trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

export function isProductionMode(options: Record<string, any> = {}, config: Record<string, any> = {}): boolean {
  if (typeof options.production === 'boolean') return options.production;
  if (typeof config?.gateway?.production === 'boolean') return config.gateway.production;
  const envVal = String(process.env.OM_ENV || '').trim().toLowerCase();
  return envVal === 'production' || envVal === 'prod';
}

function hasFiniteBudgetLimit(config: Record<string, any>): boolean {
  const budget = config?.routing?.budget || config?.budget;
  if (!budget || typeof budget !== 'object') return false;
  const keys = [
    'maxSessionTokens',
    'maxSessionCostUsd',
    'maxHourlyTokens',
    'maxHourlyCostUsd',
    'maxDailyTokens',
    'maxDailyCostUsd',
    'maxWindowTokens',
    'maxWindowCostUsd'
  ];
  return keys.some((k) => typeof budget[k] === 'number' && Number.isFinite(budget[k]) && budget[k] > 0);
}

function hasMultiUserAuthMechanism(authConfig?: GatewayAuthConfig): boolean {
  if (!authConfig) return false;
  if (Array.isArray(authConfig.users) && authConfig.users.length > 0) return true;
  if (authConfig.jwtSecret || process.env.OM_JWT_SECRET) return true;
  if (authConfig.jwksUri || process.env.OM_JWKS_URI) return true;
  if (authConfig.jwks && Array.isArray(authConfig.jwks.keys) && authConfig.jwks.keys.length > 0) return true;
  return false;
}

/**
 * Validate fail-closed enterprise production invariants before the gateway starts serving traffic.
 */
export function validateProductionPreflight(input: ProductionPreflightInput): ProductionPreflightResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const cfg = input.config || {};
  const sec = cfg.security || {};
  const sbMode: SandboxMode = sec.sandbox?.mode || 'auto';
  const sandboxBackend = input.sandboxBackend ?? detectSandboxBackend(sbMode);

  if (sec.sandbox?.strict !== true) {
    errors.push('security.sandbox.strict must be true in production mode.');
  }
  if (sbMode === 'off' || sandboxBackend === 'none') {
    errors.push(`A working OS or container sandbox backend is required in production (detected: '${sandboxBackend}').`);
  }
  if (sec.allowAllCommands === true) {
    errors.push('security.allowAllCommands must be false in production mode.');
  }
  if (sec.allowExternalPaths === true) {
    errors.push('security.allowExternalPaths must be false in production mode.');
  }
  if (sec.allowPrivateNetwork === true) {
    errors.push('security.allowPrivateNetwork must be false in production mode.');
  }
  if (!(typeof cfg.maxSteps === 'number' && Number.isFinite(cfg.maxSteps) && cfg.maxSteps > 0)) {
    errors.push('maxSteps must be a finite positive integer in production mode (unbounded maxSteps=0 is disallowed).');
  }
  if (!hasFiniteBudgetLimit(cfg)) {
    errors.push('A finite token or USD budget limit (routing.budget.*) must be configured in production mode.');
  }

  const nonLoopback = !isLoopbackHost(input.host);
  const authMode = input.authConfig?.mode || 'local';
  if (nonLoopback) {
    if (authMode === 'multiuser') {
      if (!hasMultiUserAuthMechanism(input.authConfig)) {
        errors.push('multiuser auth requires configured users, jwtSecret/OM_JWT_SECRET, or jwksUri/OM_JWKS_URI.');
      }
    } else if (input.isEphemeralToken) {
      errors.push('Non-loopback bind requires an explicit OM_GATEWAY_TOKEN or multiuser auth configuration (ephemeral tokens are disallowed).');
    }
  } else if (input.isEphemeralToken && authMode !== 'multiuser') {
    warnings.push('Using an ephemeral gateway token on loopback; configure OM_GATEWAY_TOKEN or multiuser auth for persistent deployments.');
  }

  if (cfg.gateway?.allowSkillCreation === true) {
    warnings.push('gateway.allowSkillCreation is enabled in production; disable it unless runtime skill authoring is explicitly required.');
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    sandboxBackend
  };
}

export function assertProductionPreflight(input: ProductionPreflightInput): ProductionPreflightResult {
  const result = validateProductionPreflight(input);
  if (!result.ok) {
    throw new Error(
      `[OMega Production Preflight Failed]\n- ${result.errors.join('\n- ')}`
    );
  }
  return result;
}

export interface GatewayMetricsSnapshot {
  uptimeSec: number;
  shuttingDown: boolean;
  activeSessions: number;
  activeTenants: number;
  sseClients: number;
  httpRequests: Map<string, number>;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    calls: number;
  };
  costUsdTotal?: number;
  routerStats?: Record<string, any>;
}

function escapePromLabel(val: string): string {
  return String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/**
 * Render zero-dependency Prometheus text exposition format (0.0.4).
 */
export function formatPrometheusMetrics(snap: GatewayMetricsSnapshot): string {
  const lines: string[] = [
    '# HELP omega_up Whether the OMega gateway is healthy and accepting traffic (1=up, 0=draining).',
    '# TYPE omega_up gauge',
    `omega_up ${snap.shuttingDown ? 0 : 1}`,
    '# HELP omega_uptime_seconds Gateway process uptime in seconds.',
    '# TYPE omega_uptime_seconds gauge',
    `omega_uptime_seconds ${Math.max(0, Math.round(snap.uptimeSec))}`,
    '# HELP omega_active_sessions Number of active in-memory agent sessions.',
    '# TYPE omega_active_sessions gauge',
    `omega_active_sessions ${snap.activeSessions}`,
    '# HELP omega_active_tenants Number of active isolated tenant runtimes.',
    '# TYPE omega_active_tenants gauge',
    `omega_active_tenants ${snap.activeTenants}`,
    '# HELP omega_sse_clients Number of connected SSE event stream clients.',
    '# TYPE omega_sse_clients gauge',
    `omega_sse_clients ${snap.sseClients}`,
    '# HELP omega_llm_calls_total Total LLM provider calls recorded.',
    '# TYPE omega_llm_calls_total counter',
    `omega_llm_calls_total ${snap.usage.calls}`,
    '# HELP omega_tokens_total Total LLM tokens consumed by direction.',
    '# TYPE omega_tokens_total counter',
    `omega_tokens_total{type="prompt"} ${snap.usage.promptTokens}`,
    `omega_tokens_total{type="completion"} ${snap.usage.completionTokens}`
  ];

  if (typeof snap.costUsdTotal === 'number' && Number.isFinite(snap.costUsdTotal)) {
    lines.push(
      '# HELP omega_cost_usd_total Estimated cumulative LLM spend in USD.',
      '# TYPE omega_cost_usd_total counter',
      `omega_cost_usd_total ${snap.costUsdTotal}`
    );
  }

  if (snap.httpRequests.size > 0) {
    lines.push(
      '# HELP omega_http_requests_total Total HTTP requests handled by method and status code.',
      '# TYPE omega_http_requests_total counter'
    );
    for (const [key, count] of snap.httpRequests.entries()) {
      const [method, status] = key.split(':');
      lines.push(
        `omega_http_requests_total{method="${escapePromLabel(method || 'GET')}",status="${escapePromLabel(status || '200')}"} ${count}`
      );
    }
  }

  const circuits = snap.routerStats?.circuits;
  if (circuits && typeof circuits === 'object') {
    const entries = Object.entries(circuits);
    if (entries.length > 0) {
      lines.push(
        '# HELP omega_router_circuit_open Whether a provider circuit breaker is currently open (1=open, 0=closed).',
        '# TYPE omega_router_circuit_open gauge'
      );
      for (const [target, info] of entries) {
        const isOpen = (info as any)?.open || (info as any)?.state === 'open' ? 1 : 0;
        lines.push(`omega_router_circuit_open{target="${escapePromLabel(target)}"} ${isOpen}`);
      }
    }
  }

  return lines.join('\n') + '\n';
}
