const SENSITIVE_ENV_KEYS = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'DEEPSEEK_API_KEY',
  'KIMI_API_KEY',
  'MOONSHOT_API_KEY',
  'QWEN_API_KEY',
  'DASHSCOPE_API_KEY',
  'GLM_API_KEY',
  'ZHIPU_API_KEY',
  'HF_TOKEN',
  'HUGGINGFACE_API_KEY',
  'HUGGINGFACEHUB_API_TOKEN',
  'OPENROUTER_API_KEY',
  'OM_GATEWAY_TOKEN',
  'OM_JWT_SECRET',
  'OM_EMBEDDING_API_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
  'DATABASE_URL',
  'SLACK_TOKEN'
]);

const SENSITIVE_ENV_KEY_RE = /(TOKEN|SECRET|API_?KEY|PASS(?:WORD)?|PWD|CREDENTIAL|AUTH|DSN|DATABASE_URL|CONN(?:ECTION)?_STRING|PRIVATE_KEY)/i;

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bhf_[A-Za-z0-9]{20,}\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._-]{24,}\b/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g
];

/**
 * Redact known API keys, sensitive environment values (by allowlist + name pattern),
 * gateway/JWT tokens, cloud credentials, PEM private keys, and URL credentials from text.
 */
export function redactSecrets(input: string): string {
  if (!input || typeof input !== 'string') return input;
  let out = input;

  for (const [key, val] of Object.entries(process.env)) {
    if (!val || val.length < 8) continue;
    if ((SENSITIVE_ENV_KEYS.has(key) || SENSITIVE_ENV_KEY_RE.test(key)) && out.includes(val)) {
      out = out.split(val).join(`[REDACTED:${key}]`);
    }
  }

  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (_match, prefix) => (prefix ? `${prefix}[REDACTED]` : '[REDACTED]'));
  }

  return out;
}

const SAFE_BASE_ENV_KEYS = new Set([
  'PATH',
  'Path',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'TMP',
  'TEMP',
  'TMPDIR',
  'SHELL',
  'ComSpec',
  'SystemRoot',
  'WINDIR',
  'OS',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'USER',
  'LOGNAME',
  'USERNAME',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'CommonProgramFiles',
  'NODE_ENV',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
  'TZ',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'GIT_TERMINAL_PROMPT',
  'GIT_PAGER',
  'PAGER'
]);

/**
 * Build a child process environment using a strict safe-key allowlist by default
 * (preventing non-OMega secrets like AWS_SECRET_ACCESS_KEY or GITHUB_TOKEN from leaking)
 * unless inheritSensitiveEnv is explicitly enabled. Explicit overrides are applied last.
 */
export function buildSafeChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  overrides: Record<string, string | undefined> = {},
  inheritSensitiveEnv = false,
  extraAllowedKeys: string[] = []
): Record<string, string | undefined> {
  const childEnv: Record<string, string | undefined> = {};
  if (inheritSensitiveEnv) {
    Object.assign(childEnv, baseEnv);
  } else {
    const extraSet = new Set(Array.isArray(extraAllowedKeys) ? extraAllowedKeys : []);
    for (const [k, v] of Object.entries(baseEnv || {})) {
      if (v === undefined) continue;
      if (SENSITIVE_ENV_KEYS.has(k)) continue;
      if (SAFE_BASE_ENV_KEYS.has(k) || extraSet.has(k)) {
        childEnv[k] = v;
      }
    }
  }
  for (const [k, v] of Object.entries(overrides || {})) {
    if (v !== undefined) {
      childEnv[k] = v;
    }
  }
  return childEnv;
}
