const LEVELS: Record<string, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100
};

function getConfiguredLevel() {
  const raw = (process.env.OM_LOG_LEVEL || 'info').toLowerCase().trim();
  return LEVELS[raw] ?? LEVELS.info;
}

function getLogFormat(): 'json' | 'text' {
  const raw = (process.env.OM_LOG_FORMAT || 'text').toLowerCase().trim();
  return raw === 'json' ? 'json' : 'text';
}

export function formatLogLine(
  level: string,
  scope: string,
  msg: string,
  meta?: unknown,
  format: 'json' | 'text' = getLogFormat()
): string {
  const ts = new Date().toISOString();
  if (format === 'json') {
    const record: Record<string, unknown> = {
      ts,
      level: level.toLowerCase(),
      scope,
      msg
    };
    if (meta !== undefined) {
      if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
        for (const [k, v] of Object.entries(meta as Record<string, unknown>)) {
          if (!(k in record)) {
            record[k] = v;
          }
        }
      } else {
        record.meta = meta;
      }
    }
    try {
      return JSON.stringify(record);
    } catch {
      return JSON.stringify({ ts, level: level.toLowerCase(), scope, msg });
    }
  }

  const base = `[${ts}] [${level.toUpperCase()}] [${scope}] ${msg}`;
  if (meta === undefined) return base;
  try {
    return `${base} ${typeof meta === 'string' ? meta : JSON.stringify(meta)}`;
  } catch {
    return base;
  }
}

export function createLogger(scope = 'OMega', baseMeta?: Record<string, unknown>) {
  const mergeMeta = (meta?: unknown): unknown => {
    if (!baseMeta) return meta;
    if (meta === undefined) return baseMeta;
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      return { ...baseMeta, ...(meta as Record<string, unknown>) };
    }
    return { ...baseMeta, meta };
  };

  return {
    debug(msg: string, meta?: unknown) {
      if (getConfiguredLevel() <= LEVELS.debug) {
        console.debug(formatLogLine('debug', scope, msg, mergeMeta(meta)));
      }
    },
    info(msg: string, meta?: unknown) {
      if (getConfiguredLevel() <= LEVELS.info) {
        console.log(formatLogLine('info', scope, msg, mergeMeta(meta)));
      }
    },
    warn(msg: string, meta?: unknown) {
      if (getConfiguredLevel() <= LEVELS.warn) {
        console.warn(formatLogLine('warn', scope, msg, mergeMeta(meta)));
      }
    },
    error(msg: string, meta?: unknown) {
      if (getConfiguredLevel() <= LEVELS.error) {
        console.error(formatLogLine('error', scope, msg, mergeMeta(meta)));
      }
    }
  };
}

export const logger = createLogger('OMega');

