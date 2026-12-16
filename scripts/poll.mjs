#!/usr/bin/env node
// poll.mjs — poll the site's RSS feeds and fetch articles not yet in the corpus.
//
//   node scripts/poll.mjs [--feeds a,b] [--max N] [--budget-minutes N] [--headless] [--dry-run]
//
// Writes articles/YYYY/MM/DD/<id>.md, state/seen.json (id -> outcome; failed/barrier items
// are retried until MAX_LIVES) and one summary line per run in articles/latest.log.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openBrowser } from '../lib/browser.mjs';
import { articleToMarkdown, corpusIds, pubDateDir } from '../lib/corpus.mjs';
import { articleStatus, fetchArticleWithRetry } from '../lib/page.mjs';
import { dataDir, site, slugOf } from '../lib/site.mjs';
import { cli, log as mklog, MAX_LIVES, nextAttempt, sleep, UA, writeAtomic } from '../lib/util.mjs';

const args = cli({ feeds: site.rss.feeds.join(','), max: undefined, 'budget-minutes': undefined, headless: false, 'dry-run': false });
const feeds = args.feeds.split(',').map((s) => s.trim()).filter(Boolean);
const max = args.max ? Number(args.max) : Infinity;
const budgetMs = args['budget-minutes'] ? Number(args['budget-minutes']) * 60_000 : Infinity;
const outDir = dataDir('articles');
const stateFile = dataDir('state', 'seen.json');
const log = mklog('[poll]');
mkdirSync(outDir, { recursive: true });
mkdirSync(dataDir('state'), { recursive: true });

// ---------- RSS ----------
function parseRss(xml, feed) {
  const items = [];
  for (const [, block] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const grab = (tag) => (block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))?.[1] ?? '')
      .replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
    const url = grab('link').split('?')[0];
    const slug = slugOf(url);
    if (slug) items.push({ feed, slug, url, title: grab('title'), pubDate: grab('pubDate') });
  }
  return items;
}

const seen = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
const existing = corpusIds(outDir); // never refetch (or overwrite) an article already in the corpus
const startedAt = new Date();

// 1. gather new items across feeds (dedupe by id)
const all = new Map(), feedErrors = [];
for (const feed of feeds) {
  try {
    const res = await fetch(site.rss.url(feed), { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    for (const it of parseRss(await res.text(), feed)) if (!all.has(it.slug)) all.set(it.slug, it);
  } catch (e) { feedErrors.push(`${feed}: ${e.message}`); }
  await sleep(400);
}
const todo = [...all.values()].filter((it) => {
  const s = seen[it.slug];
  return !existing.has(it.slug) && !(s?.ok && !s.barrier) && (s?.attempts ?? 0) < MAX_LIVES;
}).slice(0, max);
log(`${all.size} items across ${feeds.length} feeds, ${todo.length} new`);
for (const e of feedErrors) log(`feed error: ${e}`);
if (args['dry-run']) { for (const it of todo) console.log(JSON.stringify(it)); process.exit(0); }

// 2. fetch
const tally = { fetched: 0, barriered: 0, failed: 0, gaveup: 0 };
const conn = todo.length ? await openBrowser({ port: 9222, headless: args.headless }) : null;
try {
  for (const it of todo) {
    if (Date.now() - startedAt > budgetMs) { log('budget exhausted, rest next run'); break; }
    const res = await fetchArticleWithRetry(conn, it.url, { site, label: 'poll' });
    const prev = seen[it.slug];
    const { status, attempts } = nextAttempt(articleStatus(res), prev?.attempts);
    if (status === 'ok') {
      const meta = { feed: it.feed, title: it.title, pubDate: it.pubDate, tags: res.article.tags ?? [], source: 'poll' };
      const dir = join(outDir, pubDateDir(res.article, meta, startedAt));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${it.slug}.md`), articleToMarkdown(res.article, meta));
    }
    seen[it.slug] = { firstSeen: prev?.firstSeen ?? startedAt.toISOString(), feed: it.feed, title: it.title,
      ok: status === 'ok', barrier: status === 'ok' ? null : res.article?.barrier ?? null, attempts };
    tally[{ ok: 'fetched', barrier: 'barriered' }[status] ?? status]++;
    writeAtomic(stateFile, seen); // incremental: a killed run must not refetch everything
    log(`${status} ${it.slug} "${(res.article?.title ?? it.title).slice(0, 70)}"`);
    await sleep(1500);
  }
} finally { conn?.close(); }

// 3. summary
const summary = { ranAt: startedAt.toISOString(), feeds, feedErrors, items: all.size, new: todo.length, ...tally };
appendFileSync(join(outDir, 'latest.log'), JSON.stringify(summary) + '\n');
log(`done: ${JSON.stringify(tally)}`);
