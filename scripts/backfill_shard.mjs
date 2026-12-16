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
//       [--concurrency 4] [--lean 1] [--sweep 1]
//
// --sweep 1 (default): after the index slice, work through this shard's share of the
// sitemap candidates (index/sitemap/*.txt, every FT article modified since 2021-12, minus
// everything in a section index). EVERY article with text is kept (filter later): its
// frontmatter records the sections.txt sections whose concept id is in its HTML (may be
// none), the page's concept ids, and its publish date (older ones too — the sitemap is by
// last-modified). Pages with no article text (video, podcast, interactive) are 'nobody'.
// This reaches articles older than the listings' 200-page cap. Sweep state:
// state/sweep-shard-<k>.tsv (append-only; terminal: ok, nobody, gaveup).
//
// Writes into --staging (default backfill-out/shard-<k>/):
//   articles/YYYY/MM/DD/<slug>.md     fetched articles (markdown corpus format)
//   state.json                        slug -> {status, attempts, at, section, title} for every attempted slug
//   sweep.tsv                         this shard's sweep state (committed history + this run's lines)
//   summary.json                      counts for the merge job's report
//
// Skips slugs already handled: this shard's state.json (resume), the poll's
// state/seen.json (rolling corpus), and any existing articles/*/<slug>.md.
// Logs counts only, never article text.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { articleStatus, CDP, ensureBrave, fetchArticleWithRetry, readJsonl, resolveSections, sectionTable, sleep } from '../ft_lib.mjs';
import { buildSlice, buildSweepSlice, mergeShardStates, parseSweepTsv, sweepLine, sweepSections, SWEEP_TERMINAL } from './backfill_lib.mjs';
import { articleToMarkdown, corpusIds, pubDateDir, walkArticles } from '../md.mjs';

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
const SWEEP = (args.sweep ?? '1') !== '0';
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
// (fetch jobs use a sparse checkout without articles/; state + seen.json carry the done set)
for (const it of walkArticles(join(HERE, 'articles'))) done.add(it.id);
// the corpus manifests (present even in the fetch jobs' sparse checkout): every article on disk
for (const id of corpusIds(join(HERE, 'articles'))) done.add(id);
const todo = slice.filter((it) => !done.has(it.slug));
console.log(`[shard ${SHARD}] slice ${slice.length}, done ${slice.length - todo.length}, todo ${todo.length}`);

// ---------- sitemap sweep candidates ----------
const TABLE = sectionTable();
const sweepFile = join(STAGING, 'sweep.tsv');
const committedSweep = join(stateDir, `sweep-shard-${SHARD}.tsv`);
let sweepTodo = [];
const sweepState = new Map();
if (SWEEP) {
  mkdirSync(STAGING, { recursive: true });
  // staging sweep.tsv = this shard's committed history (once), then appended to
  if (!existsSync(sweepFile)) writeFileSync(sweepFile, existsSync(committedSweep) ? readFileSync(committedSweep, 'utf8') : '');
  const texts = existsSync(stateDir) ? readdirSync(stateDir).filter((f) => /^sweep-shard-\d+\.tsv$/.test(f) && f !== `sweep-shard-${SHARD}.tsv`)
    .map((f) => readFileSync(join(stateDir, f), 'utf8')) : [];
  texts.push(readFileSync(sweepFile, 'utf8'));
  for (const [k, v] of parseSweepTsv(texts)) sweepState.set(k, v);
  // never sweep what a listing already covers (any section in sections.txt), nor anything done
  const exclude = new Set(done);
  for (const { name } of TABLE) {
    const f = join(HERE, 'index', `${name}.jsonl`);
    if (existsSync(f)) for (const it of readJsonl(f)) { const sl = it.url?.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)?.[0]; if (sl) exclude.add(sl); }
  }
  for (const [k, v] of sweepState) if (SWEEP_TERMINAL.has(v.status)) exclude.add(k);
  const smDir = join(HERE, 'index', 'sitemap');
  const rows = existsSync(smDir) ? readdirSync(smDir).filter((f) => /^\d{4}-\d{2}\.txt$/.test(f)).sort()
    .flatMap((f) => readFileSync(join(smDir, f), 'utf8').split('\n').map((l) => { const [slug, lastmod] = l.split(' '); return { slug, lastmod }; }).filter((r) => r.slug)) : [];
  sweepTodo = buildSweepSlice(rows, { shard: SHARD, of: OF, exclude });
  const tally = {};
  for (const v of sweepState.values()) tally[v.status] = (tally[v.status] ?? 0) + 1;
  console.log(`[shard ${SHARD}] sweep: ${rows.length} sitemap rows, todo ${sweepTodo.length}, state ${JSON.stringify(tally)}`);
}
// On a loaded page: which section concept ids are in the HTML, is it a live blog, and is
// it a genuine FT page (not a challenge interstitial / error shell) — only then may a page
// without section ids be settled as off-section.
const SWEEP_JS = `(() => {
  const h = document.documentElement.outerHTML;
  const ids = ${JSON.stringify(TABLE.map((r) => r.concept).filter(Boolean))}.filter((i) => h.includes(i));
  const ld = [...document.querySelectorAll('script[type="application/ld+json"]')].map((x) => x.textContent).join(' ');
  const live = /LiveBlogPosting/.test(ld) || !!document.querySelector('[data-trackable="live-blog"], .live-blog, [class*="LiveBlog"]');
  const real = location.hostname === 'www.ft.com' && !!document.querySelector('meta[property="og:title"]')
    && !/security verification|just a moment|attention required/i.test(document.title);
  return { ids, live, real };
})()`;

// ---------- fetch ----------
mkdirSync(join(STAGING, 'articles'), { recursive: true });
// Atomic writes: a kill mid-write must not corrupt state.json/summary.json.
const writeJsonAtomic = (file, obj) => {
  writeFileSync(file + '.tmp', JSON.stringify(obj, null, 2));
  renameSync(file + '.tmp', file);
};
const saveState = () => writeJsonAtomic(stateFile, state);
const startedAt = Date.now();
const counts = { fetched: 0, barrier: 0, failed: 0, gaveup: 0, skippedDone: slice.length - todo.length, remaining: todo.length + sweepTodo.length,
  sweepFetched: 0, nobody: 0, sweepRemaining: sweepTodo.length };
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

async function handleSweep(it, w) {
  const url = `https://www.ft.com/content/${it.slug}`;
  const res = await fetchArticleWithRetry(cdp, url, 3, {
    spoofHeaders: true, contextMode: CONTEXT_MODE, challengeBailMs: CHALLENGE_BAIL_MS, lean: LEAN, reconnect,
    extraJs: SWEEP_JS, shellGraceMs: 5000,
    // a genuine, unchallenged FT page still without article text after the grace period is
    // not an article (video/podcast/interactive): record it instead of retrying 3x5 times
    settle: (r) => !!(r.extra?.real && !r.challengeSeen && !r.article?.barrier && (r.article?.paragraphCount ?? 0) === 0),
  });
  const prev = sweepState.get(it.slug);
  const a = res.article;
  const published = a?.published ?? a?.jsonld?.datePublished ?? '';
  let status, sections = [];
  if (res.settled) status = 'nobody';
  else {
    status = articleStatus(res);
    // membership is recorded, not used to discard: keep every article (filter later)
    if (status === 'ok') sections = sweepSections(res.extra?.ids ?? [], TABLE, { live: res.extra?.live });
  }
  const attempts = SWEEP_TERMINAL.has(status) ? (prev?.attempts ?? 0) : (prev?.attempts ?? 0) + 1;
  if (!SWEEP_TERMINAL.has(status) && attempts >= 5) status = 'gaveup';
  if (status === 'ok') {
    const rss = { feed: sections[0] ?? 'ft', title: a.title, pubDate: published, sections, concepts: a.concepts ?? [], source: 'sweep' };
    const dir = join(STAGING, 'articles', pubDateDir(a, rss));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${it.slug}.md`), articleToMarkdown(a, rss));
  }
  const rec = { slug: it.slug, status, attempts, at: new Date().toISOString().slice(0, 16), published, sections };
  sweepState.set(it.slug, rec);
  appendFileSync(sweepFile, sweepLine(rec) + '\n');
  if (status === 'ok') counts.sweepFetched++;
  else counts[status]++; // nobody / barrier / failed / gaveup
  counts.remaining--; counts.sweepRemaining--;
  saveSummary();
  if (status === 'ok' || !SWEEP_TERMINAL.has(status)) {
    console.log(`[shard ${SHARD}/w${w}] sweep ${status} ${it.slug} ${sections.join(',')} ${published.slice(0, 10)} "${(a?.title ?? '').slice(0, 50)}"`);
  }
}

async function handle(it, w) {
  if (it.sweep) return handleSweep(it, w);
  const res = await fetchArticleWithRetry(cdp, it.url, 3, { spoofHeaders: true, contextMode: CONTEXT_MODE, challengeBailMs: CHALLENGE_BAIL_MS, lean: LEAN, reconnect });
  let status = articleStatus(res);
  // 'barrier'/'failed' are retryable: count attempts across runs; at 5 the
  // slug becomes 'gaveup' — kept in state, never retried, counted separately.
  const attempts = status === 'ok' ? (state[it.slug]?.attempts ?? 0) : (state[it.slug]?.attempts ?? 0) + 1;
  if (status !== 'ok' && attempts >= 5) status = 'gaveup';
  if (status === 'ok') {
    const a = res.article;
    const rss = { feed: it.section, title: it.title, pubDate: it.datetime, sections: [it.section], concepts: a.concepts ?? [], source: 'listing' };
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
  if (todo.length + sweepTodo.length > 0) {
    cdp = new CDP(await ensureBrave({ port: 9222 }));
    await cdp.open();
    // CONCURRENCY workers on one browser, each article in its own cookie jar
    // (contextMode 'article'), pulling from a shared queue. Node is single-
    // threaded, so the state/summary writes between awaits don't interleave.
    // index items first (all relevant), then sweep candidates
    const queue = [...todo, ...sweepTodo.map((x) => ({ ...x, sweep: true }))];
    let next = 0, budgetLogged = false, stopReason = null;
    // Circuit breaker: Cloudflare sometimes escalates one runner's IP so even same-jar
    // retries are re-challenged (CI 2026-12-16: 30 ok, then 89 straight failures in 3 min).
    // Failures burn articles' 5 lives, so when >= BREAKER_FAILS of the last BREAKER_WINDOW
    // outcomes failed, every worker pauses (3, 6, 12 min); after BREAKER_MAX_TRIPS without
    // recovery the shard ends the round early: untouched items keep their lives, and the
    // next chained round runs on fresh runners (new IPs).
    const BREAKER_WINDOW = 16, BREAKER_FAILS = 12, BREAKER_MAX_TRIPS = 3;
    const recent = [];
    let trips = 0, pausedUntil = 0;
    const record = (failed) => {
      recent.push(failed); if (recent.length > BREAKER_WINDOW) recent.shift();
      if (!failed) { if (trips && recent.slice(-4).every((f) => !f)) trips = 0; return; } // recovered
      if (pausedUntil > Date.now() || recent.length < BREAKER_WINDOW || recent.filter(Boolean).length < BREAKER_FAILS) return;
      trips++; recent.length = 0;
      if (trips > BREAKER_MAX_TRIPS) { stopReason = `circuit breaker: still failing after ${BREAKER_MAX_TRIPS} pauses (IP escalated?)`; return; }
      const mins = 3 * 2 ** (trips - 1);
      pausedUntil = Date.now() + mins * 60_000;
      console.log(`[shard ${SHARD}] circuit breaker trip ${trips}: ${BREAKER_FAILS}+ of last ${BREAKER_WINDOW} failed, pausing ${mins} min`);
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async (_, w) => {
      await sleep(w * 1500); // stagger the first navigations
      while (next < queue.length && !stopReason) {
        if (Date.now() - startedAt > BUDGET_MS) {
          if (!budgetLogged) { budgetLogged = true; console.log(`[shard ${SHARD}] budget exhausted`); }
          return;
        }
        while (pausedUntil > Date.now() && !stopReason) await sleep(Math.min(5000, pausedUntil - Date.now()));
        if (stopReason) break;
        const it = queue[next++];
        const before = counts.failed + counts.barrier + counts.gaveup;
        try { await handle(it, w); record(counts.failed + counts.barrier + counts.gaveup > before); }
        catch (e) { console.log(`[shard ${SHARD}/w${w}] error ${it.slug}: ${e.message}`); record(true); } // leave it for next round
        await sleep(1500);
      }
    }));
    if (stopReason) console.log(`[shard ${SHARD}] ending round early — ${stopReason}`);
  }
} finally {
  // A crash/kill mid-loop must still leave a summary and a consistent state.
  cdp?.close();
  // remaining = queue items not attempted this run (both kinds); kept up to date incrementally
  counts.remaining = Math.max(0, counts.remaining);
  saveSummary();
  saveState();
}
console.log(`[shard ${SHARD}] done: ${JSON.stringify(counts)}`);
