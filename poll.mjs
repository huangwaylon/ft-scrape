#!/usr/bin/env node
// poll.mjs — poll FT RSS feeds, fetch new articles via the Brave CDP pipeline, store JSON.
//
// Usage:
//   node poll.mjs [--feeds home,world,companies,technology,markets,opinion,lex]
//                 [--max N] [--out dir] [--state file] [--port 9222] [--headless] [--dry-run]
//                 [--format json|md] [--spoof] [--budget-minutes N] [--context-mode shared|article|attempt] [--challenge-bail-ms N]
//
// State file tracks seen article UUIDs so only new articles are fetched.
// Output layout: <out>/<YYYY-MM-DD>/<uuid>.{json,md}  (+ <out>/latest.log summary lines,
// + <out>/README.md index when --format md)
// --spoof uses the CDP header override (Chrome/CI), by default in a throwaway browser
// context per article (--context-mode, see ft_lib CONTEXT_MODES); without --spoof it is
// the extension path (Brave), always in the shared context (extensions do not run in
// fresh contexts).

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { articleStatus, CDP, ensureBrave, fetchArticleWithRetry, ftSlug, HERE, sleep } from './ft_lib.mjs';
import { articleToMarkdown, pubDateDir, rebuildIndex } from './md.mjs';

const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_FEEDS = ['home', 'world', 'companies', 'technology', 'markets', 'opinion', 'lex'];

// ---------- args ----------
const args = process.argv.slice(2);
let feeds = DEFAULT_FEEDS;
let max = Infinity;
let outDir = join(HERE, 'articles');
let stateFile = join(HERE, 'state', 'seen.json');
let port = 9222;
let headless = false;
let dryRun = false;
let format = 'json';
let spoof = false;
let budgetMs = Infinity; // stop starting new fetches after this long
let contextMode = null;
let challengeBailMs = 1000; // see backfill_shard.mjs; --challenge-bail-ms 0 to wait challenges out
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--feeds') feeds = args[++i].split(',').map((s) => s.trim()).filter(Boolean);
  else if (args[i] === '--max') max = Number(args[++i]);
  else if (args[i] === '--out') outDir = args[++i];
  else if (args[i] === '--state') stateFile = args[++i];
  else if (args[i] === '--port') port = Number(args[++i]);
  else if (args[i] === '--headless') headless = true;
  else if (args[i] === '--dry-run') dryRun = true;
  else if (args[i] === '--format') format = args[++i];
  else if (args[i] === '--spoof') spoof = true;
  else if (args[i] === '--budget-minutes') budgetMs = Number(args[++i]) * 60_000;
  else if (args[i] === '--context-mode') contextMode = args[++i];
  else if (args[i] === '--challenge-bail-ms') challengeBailMs = Number(args[++i]) || null;
}
contextMode = spoof ? (contextMode ?? 'article') : 'shared';
mkdirSync(outDir, { recursive: true });
mkdirSync(join(stateFile, '..'), { recursive: true });

// ---------- RSS ----------
function parseRss(xml, feed) {
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const block = m[1];
    const grab = (tag) => {
      const t = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))?.[1] ?? '';
      return t.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
    };
    const link = grab('link');
    const slug = ftSlug(link);
    if (!/content\/[0-9a-f-]{36}/.test(link)) continue; // skip non-article links
    items.push({
      feed, slug, url: link.split('?')[0],
      title: grab('title'), pubDate: grab('pubDate'),
    });
  }
  return items;
}

async function fetchFeed(feed) {
  const url = `https://www.ft.com/rss/${feed}`;
  const res = await fetch(url, { headers: { 'User-Agent': BROWSER_UA } });
  if (!res.ok) throw new Error(`rss/${feed} -> HTTP ${res.status}`);
  return parseRss(await res.text(), feed);
}

// ---------- state ----------
const seen = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
// Atomic write: a kill mid-write must not corrupt seen.json.
const saveState = () => {
  writeFileSync(stateFile + '.tmp', JSON.stringify(seen, null, 2));
  renameSync(stateFile + '.tmp', stateFile);
};

// Slugs with a file anywhere under articles/<date>/ — backfill may already
// have a good copy there; never overwrite it.
const existingSlugs = new Set();
for (const d of readdirSync(outDir)) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
  for (const f of readdirSync(join(outDir, d))) {
    if (f.endsWith('.md') || f.endsWith('.json')) existingSlugs.add(f.replace(/\.(md|json)$/, ''));
  }
}

// ---------- main ----------
const startedAt = new Date();

// 1. gather new items across feeds (dedupe by slug)
const allItems = new Map();
const feedErrors = [];
for (const f of feeds) {
  try {
    for (const item of await fetchFeed(f)) {
      if (!allItems.has(item.slug)) allItems.set(item.slug, item);
    }
  } catch (e) {
    feedErrors.push(`${f}: ${e.message}`);
  }
  await sleep(400);
}
// Skip articles already on disk (e.g. from backfill — fetching them would
// only be discarded and would eat the --max cap), already fetched OK, or that
// exhausted 5 attempts (gaveup); barrier/failed entries are retried.
const newItems = [...allItems.values()]
  .filter((it) => {
    if (existingSlugs.has(it.slug)) return false;
    const s = seen[it.slug];
    return !s || !((s.ok === true && !s.barrier) || (s.attempts ?? 0) >= 5);
  })
  .slice(0, max);
console.error(`[poll] ${allItems.size} items across ${feeds.length} feeds, ${newItems.length} new (cap ${max === Infinity ? 'none' : max})`);
for (const e of feedErrors) console.error(`[poll] feed error: ${e}`);

if (dryRun) {
  for (const it of newItems) console.log(JSON.stringify({ dryRun: true, ...it }));
  process.exit(0);
}

// 2. fetch new articles via Brave CDP
let cdp = null;
const results = [];
// fetchArticleWithRetry calls this between attempts on CDP/socket errors:
// drop the dead connection, re-attach (or relaunch) Brave, hand back a new CDP.
async function reconnect() {
  cdp?.close();
  const wsUrl = await ensureBrave({ port, headless });
  const next = new CDP(wsUrl);
  await next.open();
  cdp = next;
  return next;
}
if (newItems.length > 0) {
  const wsUrl = await ensureBrave({ port, headless });
  cdp = new CDP(wsUrl);
  await cdp.open();
  console.error(`[poll] connected: ${wsUrl}`);
}

for (const item of newItems) {
  if (Date.now() - startedAt > budgetMs) { console.error('[poll] budget exhausted, rest next run'); break; }
  const res = await fetchArticleWithRetry(cdp, item.url, 3, { spoofHeaders: spoof, contextMode, challengeBailMs: spoof ? challengeBailMs : null, reconnect });
  if (res.cdp) cdp = res.cdp; // reconnect swaps in a fresh connection
  const status = articleStatus(res);
  const prev = seen[item.slug];
  const record = {
    slug: item.slug, url: item.url, feed: item.feed, rssTitle: item.title,
    rssPubDate: item.pubDate, ok: res.ok, status,
  };
  if (status === 'ok') {
    const a = res.article;
    record.title = a.title;
    record.paragraphs = a.paragraphCount;
    record.bodyChars = a.body?.length ?? 0;
    if (existingSlugs.has(item.slug)) {
      record.skippedExisting = true; // a good copy already exists (e.g. from backfill)
    } else {
      const rss = { feed: item.feed, title: item.title, pubDate: item.pubDate, concepts: a.concepts ?? [], source: 'poll' };
      const dir = join(outDir, pubDateDir(a, rss, startedAt)); // filed by publication date
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${item.slug}.${format}`);
      writeFileSync(file, format === 'md' ? articleToMarkdown(a, rss) : JSON.stringify({ ...a, rss }, null, 2));
      record.file = file;
      existingSlugs.add(item.slug);
    }
  } else {
    record.barrier = res.article?.barrier ?? null;
    if (res.article?.truncated) record.truncated = true;
    if (!res.ok) record.error = res.error;
  }
  // Retryable state: non-ok outcomes increment the attempt counter (at 5 the
  // article is gaveup and skipped for good); ok just records ok:true,
  // barrier:null and resets nothing else.
  const attempts = status === 'ok' ? (prev?.attempts ?? 0) : (prev?.attempts ?? 0) + 1;
  record.attempts = attempts;
  seen[item.slug] = {
    firstSeen: prev?.firstSeen ?? startedAt.toISOString(),
    feed: item.feed, title: item.title,
    ok: status === 'ok',
    barrier: status === 'ok' ? null : (record.barrier ?? null),
    attempts,
  };
  results.push(record);
  saveState(); // incremental: a killed run must not re-fetch everything next time
  await sleep(1500); // be polite
}
saveState();
cdp?.close();
if (format === 'md') rebuildIndex(outDir);

// 3. summary
const gaveup = (r) => r.status !== 'ok' && (r.attempts ?? 0) >= 5;
const summary = {
  ranAt: startedAt.toISOString(),
  feeds, feedErrors,
  items: allItems.size, new: newItems.length,
  fetched: results.filter((r) => r.status === 'ok').length,
  barriered: results.filter((r) => r.status === 'barrier' && !gaveup(r)).length,
  failed: results.filter((r) => r.status === 'failed' && !gaveup(r)).length,
  gaveup: results.filter(gaveup).length,
};
appendFileSync(join(outDir, 'latest.log'), JSON.stringify(summary) + '\n');
for (const r of results) console.log(JSON.stringify(r));
console.error(`[poll] done: ${JSON.stringify({ fetched: summary.fetched, barriered: summary.barriered, failed: summary.failed, gaveup: summary.gaveup })}`);
