#!/usr/bin/env node
// poll.mjs — poll FT RSS feeds, fetch new articles via the Brave CDP pipeline, store JSON.
//
// Usage:
//   node poll.mjs [--feeds home,world,companies,technology,markets,opinion,lex]
//                 [--max N] [--out dir] [--state file] [--port 9222] [--headless] [--dry-run]
//                 [--format json|md] [--spoof]
//
// State file tracks seen article UUIDs so only new articles are fetched.
// Output layout: <out>/<YYYY-MM-DD>/<uuid>.{json,md}  (+ <out>/latest.log summary lines,
// + <out>/README.md index when --format md)
// --spoof uses the CDP header override (Chrome/CI); default is the extension path (Brave).

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { CDP, ensureBrave, fetchArticleWithRetry, ftSlug, HERE, sleep } from './ft_lib.mjs';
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
}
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
const saveState = () => writeFileSync(stateFile, JSON.stringify(seen, null, 2));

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
const newItems = [...allItems.values()].filter((it) => !seen[it.slug]).slice(0, max);
console.error(`[poll] ${allItems.size} items across ${feeds.length} feeds, ${newItems.length} new (cap ${max === Infinity ? 'none' : max})`);
for (const e of feedErrors) console.error(`[poll] feed error: ${e}`);

if (dryRun) {
  for (const it of newItems) console.log(JSON.stringify({ dryRun: true, ...it }));
  process.exit(0);
}

// 2. fetch new articles via Brave CDP
let cdp = null;
const results = [];
if (newItems.length > 0) {
  const wsUrl = await ensureBrave({ port, headless });
  cdp = new CDP(wsUrl);
  await cdp.open();
  console.error(`[poll] connected: ${wsUrl}`);
}

for (const item of newItems) {
  const res = await fetchArticleWithRetry(cdp, item.url, 3, { spoofHeaders: spoof });
  const record = {
    slug: item.slug, url: item.url, feed: item.feed, rssTitle: item.title,
    rssPubDate: item.pubDate, ok: res.ok,
  };
  if (res.ok) {
    const a = res.article ?? {};
    record.title = a.title;
    record.barrier = a.barrier;
    record.paragraphs = a.paragraphCount;
    record.bodyChars = a.body?.length ?? 0;
    const rss = { feed: item.feed, title: item.title, pubDate: item.pubDate };
    const dir = join(outDir, pubDateDir(a, rss, startedAt)); // filed by publication date
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${item.slug}.${format}`);
    writeFileSync(file, format === 'md' ? articleToMarkdown(a, rss) : JSON.stringify({ ...a, rss }, null, 2));
    record.file = file;
  } else {
    record.error = res.error;
  }
  results.push(record);
  // Mark as seen regardless of barrier/failure so we don't hammer the same article every poll;
  // barriered ones can be re-attempted with tools/retry_barriered if desired.
  seen[item.slug] = { firstSeen: startedAt.toISOString(), feed: item.feed, title: item.title, ok: res.ok, barrier: record.barrier ?? null };
  saveState(); // incremental: a killed run must not re-fetch everything next time
  await sleep(1500); // be polite
}
saveState();
cdp?.close();
if (format === 'md') rebuildIndex(outDir);

// 3. summary
const summary = {
  ranAt: startedAt.toISOString(),
  feeds, feedErrors,
  items: allItems.size, new: newItems.length,
  fetched: results.filter((r) => r.ok && !r.barrier).length,
  barriered: results.filter((r) => r.barrier).length,
  failed: results.filter((r) => !r.ok).length,
};
appendFileSync(join(outDir, 'latest.log'), JSON.stringify(summary) + '\n');
for (const r of results) console.log(JSON.stringify(r));
console.error(`[poll] done: ${JSON.stringify({ fetched: summary.fetched, barriered: summary.barriered, failed: summary.failed })}`);
