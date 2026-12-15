#!/usr/bin/env node
// backfill_shard.mjs — fetch one deterministic slice of the 5-year archive.
//
// The slice: every index/<section>.jsonl item with datetime >= --since and
// fnv1a(slug) % --of == --shard. Deterministic, so no shard plan files are
// needed; every runner computes the same split from the committed index.
//
// Usage:
//   node scripts/backfill_shard.mjs --shard 0 --of 8 \
//       [--sections alphaville,unhedged,markets,equities] [--since 2021-12-01] \
//       [--budget-minutes 320] [--staging dir]
//
// Writes into --staging (default backfill-out/shard-<k>/):
//   articles/YYYY-MM-DD/<slug>.md     fetched articles (markdown corpus format)
//   state.json                        slug -> {status, attempts, at, section, title} for every attempted slug
//   summary.json                      counts for the merge job's report
//
// Skips slugs already handled: this shard's state.json (resume), the poll's
// state/seen.json (rolling corpus), and any existing articles/*/<slug>.md.
// Logs counts only, never article text.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CDP, ensureBrave, fetchArticleWithRetry, ftSlug, sleep } from '../ft_lib.mjs';
import { articleToMarkdown, pubDateDir } from '../md.mjs';

const HERE = join(dirname(fileURLToPath(import.meta.url)), '..');

// ---------- args ----------
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) =>
  a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1]]] : acc, []));
const SHARD = Number(args.shard);
const OF = Number(args.of ?? 8);
const SECTIONS = (args.sections ?? 'alphaville,unhedged,markets,equities').split(',');
const SINCE = args.since ?? '2021-12-01';
const BUDGET_MS = Number(args['budget-minutes'] ?? 320) * 60_000;
const STAGING = args.staging ?? join(HERE, 'backfill-out', `shard-${SHARD}`);
if (!Number.isInteger(SHARD) || SHARD < 0 || SHARD >= OF) {
  console.error(`bad --shard ${args.shard} (of ${OF})`);
  process.exit(2);
}

// FNV-1a 32-bit — stable across runs and machines.
function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
}

// ---------- load the index slice ----------
const slice = [];
for (const section of SECTIONS) {
  const file = join(HERE, 'index', `${section}.jsonl`);
  if (!existsSync(file)) { console.log(`[shard ${SHARD}] no index for ${section}, skipping`); continue; }
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const it = JSON.parse(line);
    if (!it.datetime || it.datetime < SINCE) continue;
    const slug = ftSlug(it.url);
    if (hash(slug) % OF !== SHARD) continue;
    slice.push({ slug, url: it.url.split('?')[0], section, title: it.title, datetime: it.datetime });
  }
}
slice.sort((a, b) => (a.datetime < b.datetime ? 1 : -1)); // newest first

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
const state = {};
const sliceSlugs = new Set(slice.map((it) => it.slug));
const stateDir = join(HERE, 'state');
if (existsSync(stateDir)) {
  for (const f of readdirSync(stateDir).filter((f) => /^backfill-shard-\d+\.json$/.test(f))) {
    for (const [slug, v] of Object.entries(JSON.parse(readFileSync(join(stateDir, f), 'utf8')))) {
      if (sliceSlugs.has(slug)) state[slug] = v;
    }
  }
}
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

// Status mapping (ft_lib contract): 'ok' only for a full article; a content
// barrier is 'barrier'; everything else (fetch errors, empty shells, truncated
// teasers) is 'failed'. Only 'ok' writes an article file.
const statusOf = (res) =>
  res.ok && res.article && res.article.paragraphCount > 0 && !res.article.barrier && !res.article.truncated ? 'ok'
  : res.ok && res.article?.barrier ? 'barrier'
  : 'failed';

let cdp = null;
// fetchArticleWithRetry calls this between attempts on CDP/socket errors:
// drop the dead connection, re-attach (or relaunch) Brave, hand back a new CDP.
async function reconnect() {
  cdp?.close();
  const next = new CDP(await ensureBrave({ port: 9222 }));
  await next.open();
  cdp = next;
  return next;
}

try {
  if (todo.length > 0) {
    const wsUrl = await ensureBrave({ port: 9222 });
    cdp = new CDP(wsUrl);
    await cdp.open();
    for (const it of todo) {
      if (Date.now() - startedAt > BUDGET_MS) { console.log(`[shard ${SHARD}] budget exhausted`); break; }
      const res = await fetchArticleWithRetry(cdp, it.url, 3, { spoofHeaders: true, reconnect });
      if (res.cdp) cdp = res.cdp; // reconnect swaps in a fresh connection
      let status = statusOf(res);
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
      saveState();
      console.log(`[shard ${SHARD}] ${status} ${it.slug} ${it.section} "${(it.title ?? '').slice(0, 60)}"`);
      await sleep(1500);
    }
  }
} finally {
  // A crash/kill mid-loop must still leave a summary and a consistent state.
  cdp?.close();
  counts.remaining = todo.length - (counts.fetched + counts.barrier + counts.failed + counts.gaveup);
  saveSummary();
  saveState();
}
console.log(`[shard ${SHARD}] done: ${JSON.stringify(counts)}`);
