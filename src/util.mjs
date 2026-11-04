import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

/** Resolve the Harness home directory (`$DSH_HOME` or `~/.dsh`). */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim();
  return join(homedir(), '.dsh');
}

/** Read a JSON file defensively; any error yields the fallback. */
export function readJsonSync(path, fallback = null) {
  try {
    const text = readFileSync(path, 'utf8');
    if (!text.trim()) return fallback;
    const value = JSON.parse(text);
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

export function sleep(ms) {
  const delay = Math.max(0, Number(ms) || 0);
  if (delay <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, delay));
}

export function clampNumber(value, min, max, fallback) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function clampInt(value, min, max, fallback) {
  return Math.round(clampNumber(value, min, max, fallback));
}

export function asString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

export function asBool(value, fallback = false) {
  return typeof value === 'boolean' ? value : fallback;
}

export function objectOrNull(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/** Short readable id for UI labels. */
export function shortId(id, head = 6, tail = 4) {
  const text = typeof id === 'string' ? id : '';
  if (text.length <= head + tail + 1) return text;
  return `${text.slice(0, head)}…${text.slice(-tail)}`;
}

/** Render a millisecond timestamp for the UI, in local time. */
export function formatTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return new Date(ms).toISOString();
  }
}
/**
 * Resolve a Host service without triggering Cordis's "without inject" guard.
 *
 * `ctx.foo` throws unless the fiber declares `inject: ['foo']`, and reading a
 * service during `apply()` can also fail while the context is still inactive.
 * Callers use this for services that are optional at activation time and get
 * resolved lazily on first use instead.
 */
export function optionalService(ctx, name) {
  try {
    const value = typeof ctx?.get === 'function' ? ctx.get(name) : null;
    return value ?? null;
  } catch {
    return null;
  }
}
