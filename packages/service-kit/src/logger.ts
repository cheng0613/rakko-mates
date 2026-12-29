const SECRET_KEY_RE = /(?:api[_-]?key|token|secret|password|authorization|passcode|private[_-]?key|master[_-]?key)/i;
const SECRET_VALUE_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|rk_(?:local|ses|shr)_[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/g;

export function redactString(input: string): string {
  return input.replace(SECRET_VALUE_RE, '[REDACTED]');
}

export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_RE.test(k) ? '[REDACTED]' : redactSecrets(v, depth + 1);
    }
    return out;
  }
  return value;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface StructuredLogger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export function createLogger(
  service: string,
  sink: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): StructuredLogger {
  const emit = (level: LogLevel, message: string, fields?: Record<string, unknown>) => {
    const entry = {
      ts: new Date().toISOString(),
      level,
      service,
      msg: redactString(message),
      ...(fields ? (redactSecrets(fields) as Record<string, unknown>) : {}),
    };
    sink(JSON.stringify(entry));
  };

  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
  };
}
