// util.mjs — small shared helpers (no site knowledge).
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const HERE = join(dirname(fileURLToPath(import.meta.url)), '..'); // repo root
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// CLI flags via node:util parseArgs (strict: unknown flags are errors). `spec` maps a flag
// to its default; booleans are flags, everything else a string. Returns { flag: value }.
export function cli(spec) {
  const options = Object.fromEntries(Object.entries(spec).map(([k, d]) =>
    [k, typeof d === 'boolean' ? { type: 'boolean', default: d } : { type: 'string', ...(d === undefined ? {} : { default: String(d) }) }]));
  return parseArgs({ options, strict: true, allowPositionals: true }).values;
}

// Atomic write: a kill mid-write never leaves a truncated file.
export function writeAtomic(file, data) {
  writeFileSync(file + '.tmp', typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  renameSync(file + '.tmp', file);
}

// Parse a .jsonl file, skipping blank and unparseable lines. Missing file -> [].
export function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').flatMap((l) => {
    if (!l.trim()) return [];
    try { return [JSON.parse(l)]; } catch { return []; }
  });
}

// Retry accounting shared by every fetcher: a non-terminal outcome costs one of an
// item's MAX_LIVES lives across runs; at MAX_LIVES it becomes 'gaveup' (terminal).
export const MAX_LIVES = 5;
export const TERMINAL = new Set(['ok', 'nobody', 'gaveup']);
export function nextAttempt(status, prevAttempts = 0) {
  if (TERMINAL.has(status)) return { status, attempts: prevAttempts };
  const attempts = prevAttempts + 1;
  return { status: attempts >= MAX_LIVES ? 'gaveup' : status, attempts };
}

export const log = (tag) => (...a) => console.log(new Date().toISOString().slice(11, 19), tag, ...a);
