#!/usr/bin/env node
// backfill_shard.mjs — fetch one deterministic slice of the 5-year archive.
//
// The slice: every index/<section>.jsonl item with datetime >= --since and
// fnv1a(slug) % --of == --shard. Deterministic, so no shard plan files are
// needed; every runner computes the same split from the committed index.
//
// Usage:
//   node scripts/backfill_shard.mjs --shard 0 --of 4 \
//       [--sections all|alphaville,unhedged,...] [--since 2021-12-01] \
//       [--budget-minutes 320] [--staging dir] [--context-mode article] [--challenge-bail-ms 1000]
//       [--concurrency 4] [--lean 1]
//
// Writes into --staging (default backfill-out/shard-<k>/):
//   articles/YYYY-MM-DD/<slug>.md     fetched articles (markdown corpus format)
//   state.json                        slug -> {status, attempts, at, section, title} for every attempted slug
//   summary.json                      counts for the merge job's report
//
// Skips slugs already handled: this shard's state.json (resume), the poll's
// state/seen.json (rolling corpus), and any existing articles/*/<slug>.md.
// Logs counts only, never article text.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { articleStatus, CDP, ensureBrave, fetchArticleWithRetry, readJsonl, resolveSections, sleep } from '../ft_lib.mjs';
import { buildSlice, mergeShardStates } from './backfill_lib.mjs';
import { articleToMarkdown, pubDateDir } from '../md.mjs';

const HERE = join(dirname(fileURLToPath(import.meta.url)), '..');

// ---------- args ----------
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) =>
  a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1]]] : acc, []));
const SHARD = Number(args.shard);
const OF = Number(args.of ?? 4);
const SECTIONS = resolveSections(args.sections); // default: all of sections.txt
const SINCE = args.since ?? '2021-12-01';
const BUDGET_MS = Number(args['budget-minutes'] ?? 320) * 60_000;
const CONTEXT_MODE = args['context-mode'] ?? 'article'; // see ft_lib CONTEXT_MODES
// Abandon a Cloudflare challenge page after this long and retry in the same jar
// (the retry passes regardless; CI 2026-12-16: 54s -> 5.3s/article, 8/8 full text).
// Articles in flight per runner (one browser, a cookie jar each). The shard count
// stays low because the account's runner pool is shared with other repos; this
// is the throughput knob. CI 2026-12-16: 4-way 16/16 ok.
const CONCURRENCY = Math.max(1, Number(args.concurrency ?? 4));
// Lean tabs (ft_lib fetchArticle opts.lean): FT + Cloudflare hosts only, no images/fonts/media.
// CI 2026-12-16: 4-way 24/24 full text, ~15% faster, far less CPU. Past 4-way the limit is
// per-IP (throughput flat at ~0.6 ok/s/runner for 4, 8, 12 in flight; extras just fail).
const LEAN = (args.lean ?? '1') !== '0';
const CHALLENGE_BAIL_MS = Number(args['challenge-bail-ms'] ?? 1000) || null; // 0 = wait challenges out
const STAGING = args.staging ?? join(HERE, 'backfill-out', `shard-${SHARD}`);
if (!Number.isInteger(SHARD) || SHARD < 0 || SHARD >= OF) {
  console.error(`bad --shard ${args.shard} (of ${OF})`);
  process.exit(2);
}

// ---------- load the index slice ----------
const entries = [];
for (const section of SECTIONS) {
  const file = join(HERE, 'index', `${section}.jsonl`);
  if (!existsSync(file)) { console.log(`[shard ${SHARD}] no index for ${section}, skipping`); continue; }
  for (const item of readJsonl(file)) entries.push({ section, item }); // bad lines skipped
}
const slice = buildSlice(entries, { since: SINCE, shard: SHARD, of: OF }); // deduped, newest first

// ---------- skip already-handled slugs ----------
const done = new Set();
// The poll's seen.json only counts as done when the article was actually
// fetched OK; barrier/failed/gaveup entries there are retryable.
const pollSeen = join(HERE, 'state', 'seen.json');
if (existsSync(pollSeen)) {
  for (const [k, v] of Object.entries(JSON.parse(readFileSync(pollSeen, 'utf8')))) {
    if (v?.ok === true && !v.barrier) done.add(k);
  }
}
// Resume: union of every committed shard state (state/backfill-shard-*.json,
// written by earlier rounds' merge jobs — robust to a changed shard count)
// plus this run's staging state. The staging state.json is written back as
// this slice's full state, which the merge job commits.
const stateFile = join(STAGING, 'state.json');
const stateDir = join(HERE, 'state');
const committed = existsSync(stateDir)
  ? readdirSync(stateDir).filter((f) => /^backfill-shard-\d+\.json$/.test(f))
      .map((f) => JSON.parse(readFileSync(join(stateDir, f), 'utf8')))
  : [];
const state = mergeShardStates(committed, new Set(slice.map((it) => it.slug)));
if (existsSync(stateFile)) Object.assign(state, JSON.parse(readFileSync(stateFile, 'utf8')));
// Only terminal states count as done; 'barrier'/'failed' entries are retried
// (their attempts counter carries over until it reaches 5 -> 'gaveup').
for (const [slug, v] of Object.entries(state)) if (v.status === 'ok' || v.status === 'gaveup') done.add(slug);
const articlesDir = join(HERE, 'articles');
if (existsSync(articlesDir)) {
  for (const d of readdirSync(articlesDir)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    for (const f of readdirSync(join(articlesDir, d))) {
      if (f.endsWith('.md') || f.endsWith('.json')) done.add(f.replace(/\.(md|json)$/, ''));
    }
  }
}
const todo = slice.filter((it) => !done.has(it.slug));
console.log(`[shard ${SHARD}] slice ${slice.length}, done ${slice.length - todo.length}, todo ${todo.length}`);

// ---------- fetch ----------
mkdirSync(join(STAGING, 'articles'), { recursive: true });
// Atomic writes: a kill mid-write must not corrupt state.json/summary.json.
const writeJsonAtomic = (file, obj) => {
  writeFileSync(file + '.tmp', JSON.stringify(obj, null, 2));
  renameSync(file + '.tmp', file);
};
const saveState = () => writeJsonAtomic(stateFile, state);
const startedAt = Date.now();
const counts = { fetched: 0, barrier: 0, failed: 0, gaveup: 0, skippedDone: slice.length - todo.length, remaining: todo.length };
const saveSummary = () => writeJsonAtomic(join(STAGING, 'summary.json'), { shard: SHARD, of: OF, ...counts });
saveSummary(); // present even if the job is killed before the first article

let cdp = null;
// fetchArticleWithRetry calls this between attempts on CDP/socket errors with
// the connection that failed. Workers share one browser, so: if another worker
// already replaced that connection, just hand back the new one; if a reconnect
// is in flight, join it. Otherwise drop the dead connection, re-attach (or
// relaunch) the browser, and publish the new CDP.
let reconnecting = null;
async function reconnect(dead) {
  if (cdp && dead && cdp !== dead && !cdp.closed) return cdp;
  reconnecting ??= (async () => {
    cdp?.close();
    const next = new CDP(await ensureBrave({ port: 9222 }));
    await next.open();
    cdp = next;
    return next;
  })().finally(() => { reconnecting = null; });
  return reconnecting;
}

async function handle(it, w) {
  const res = await fetchArticleWithRetry(cdp, it.url, 3, { spoofHeaders: true, contextMode: CONTEXT_MODE, challengeBailMs: CHALLENGE_BAIL_MS, lean: LEAN, reconnect });
  let status = articleStatus(res);
  // 'barrier'/'failed' are retryable: count attempts across runs; at 5 the
  // slug becomes 'gaveup' — kept in state, never retried, counted separately.
  const attempts = status === 'ok' ? (state[it.slug]?.attempts ?? 0) : (state[it.slug]?.attempts ?? 0) + 1;
  if (status !== 'ok' && attempts >= 5) status = 'gaveup';
  if (status === 'ok') {
    const a = res.article;
    const rss = { feed: it.section, title: it.title, pubDate: it.datetime };
    const dir = join(STAGING, 'articles', pubDateDir(a, rss)); // filed by publication date
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${it.slug}.md`), articleToMarkdown(a, rss));
  }
  state[it.slug] = { status, attempts, at: new Date().toISOString(), section: it.section, title: it.title };
  counts[status === 'ok' ? 'fetched' : status]++;
  counts.remaining--;
  saveState();
  saveSummary(); // a job-timeout kill skips the finally below
  console.log(`[shard ${SHARD}/w${w}] ${status} ${it.slug} ${it.section} "${(it.title ?? '').slice(0, 60)}"`);
}

try {
  if (todo.length > 0) {
    cdp = new CDP(await ensureBrave({ port: 9222 }));
    await cdp.open();
    // CONCURRENCY workers on one browser, each article in its own cookie jar
    // (contextMode 'article'), pulling from a shared queue. Node is single-
    // threaded, so the state/summary writes between awaits don't interleave.
    let next = 0, budgetLogged = false;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, async (_, w) => {
      await sleep(w * 1500); // stagger the first navigations
      while (next < todo.length) {
        if (Date.now() - startedAt > BUDGET_MS) {
          if (!budgetLogged) { budgetLogged = true; console.log(`[shard ${SHARD}] budget exhausted`); }
          return;
        }
        const it = todo[next++];
        try { await handle(it, w); }
        catch (e) { console.log(`[shard ${SHARD}/w${w}] error ${it.slug}: ${e.message}`); } // leave it for next round
        await sleep(1500);
      }
    }));
  }
} finally {
  // A crash/kill mid-loop must still leave a summary and a consistent state.
  cdp?.close();
  counts.remaining = todo.length - (counts.fetched + counts.barrier + counts.failed + counts.gaveup);
  saveSummary();
  saveState();
}
console.log(`[shard ${SHARD}] done: ${JSON.stringify(counts)}`);
