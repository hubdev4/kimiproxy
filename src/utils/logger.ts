import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const REDACT_RE = /(authorization|cookie|token|api[_-]?key|password|secret)(["'\s:=]+)([^"'\s,}]+)/gi;

function isDevLogEnabled(): boolean {
  return process.env.KIMIPROXY_DEV_LOG === 'true' || process.env.DEV_LOG === 'true';
}

function logDir(): string {
  return process.env.KIMIPROXY_LOG_DIR || path.join(process.cwd(), 'logs');
}

function logFile(): string {
  return path.join(logDir(), 'kimiproxy-dev.log');
}

export function redact(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.replace(REDACT_RE, (_m, key, sep) => `${key}${sep}[redacted]`);
  }
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (/authorization|cookie|token|api[_-]?key|password|secret/i.test(key)) {
        out[key] = '[redacted]';
      } else {
        out[key] = redact(val);
      }
    }
    return out;
  }
  return value;
}

export function hashText(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function snippet(text: string, max = 500): string {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  const clipped = cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
  return String(redact(clipped));
}

export function devLog(event: string, data: Record<string, unknown> = {}): void {
  if (!isDevLogEnabled()) return;
  const entry = redact({
    ts: new Date().toISOString(),
    event,
    ...data,
  });
  try {
    fs.mkdirSync(logDir(), { recursive: true });
    fs.appendFileSync(logFile(), `${JSON.stringify(entry)}\n`);
  } catch (err: any) {
    console.warn('[KimiProxy] failed to write dev log:', err?.message || err);
  }
}
