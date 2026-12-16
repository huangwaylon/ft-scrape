#!/usr/bin/env node
// sitemap_index.mjs — candidate list for the sitemap sweep: every /content/<uuid> in FT's
// monthly archive sitemaps (https://www.ft.com/sitemaps/archive-YYYY-M.xml) from --since on.
// Plain HTTP, no browser (sitemaps aren't behind the Cloudflare challenge).
//
// Archives are keyed by LAST-MODIFIED month and carry no section, so the union of months
// >= since is a superset of articles published >= since; the sweep fetches each candidate
// and decides membership from the page (backfill_shard.mjs --sweep).
//
// Usage: node scripts/sitemap_index.mjs [--since 2021-12] [--refresh-recent 2]
// Writes index/sitemap/YYYY-MM.txt: one "<slug> <lastmod YYYY-MM-DD>" per line, sorted.
// Months already on disk are skipped except the most recent --refresh-recent ones.
import { existsSync, mkdirSync, readdirSync, writeFileSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) =>
  a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1]]] : acc, []));
const SINCE = args.since ?? '2021-12';
const REFRESH = Number(args['refresh-recent'] ?? 2);
const DIR = join(HERE, 'index', 'sitemap');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
mkdirSync(DIR, { recursive: true });

async function get(url) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA } });
      if (res.ok) return await res.text();
      console.log(`${url} -> HTTP ${res.status} (attempt ${attempt})`);
    } catch (e) { console.log(`${url} -> ${e.message} (attempt ${attempt})`); }
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
  throw new Error(`giving up on ${url}`);
}

const index = await get('https://www.ft.com/sitemaps/index.xml');
const months = [...new Set([...index.matchAll(/archive-(\d{4})-(\d{1,2})\.xml/g)]
  .map(([, y, m]) => `${y}-${m.padStart(2, '0')}`))]
  .filter((ym) => ym >= SINCE).sort();
const recent = new Set(months.slice(-REFRESH));
let fetched = 0, total = 0;
for (const ym of months) {
  const out = join(DIR, `${ym}.txt`);
  if (existsSync(out) && !recent.has(ym)) continue;
  const [y, m] = ym.split('-');
  const xml = await get(`https://www.ft.com/sitemaps/archive-${y}-${Number(m)}.xml`);
  const rows = new Map();
  for (const [, url, lastmod] of xml.matchAll(/<url>\s*<loc>([^<]+)<\/loc>\s*(?:<lastmod>([^<]+)<\/lastmod>)?/g)) {
    const slug = url.match(/\/content\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/)?.[1];
    if (slug) rows.set(slug, (lastmod ?? '').slice(0, 10));
  }
  const body = [...rows].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([s, d]) => `${s} ${d}`).join('\n') + '\n';
  writeFileSync(out + '.tmp', body); renameSync(out + '.tmp', out);
  fetched++; total += rows.size;
  console.log(`${ym}: ${rows.size} articles`);
  await new Promise((r) => setTimeout(r, 500)); // be gentle
}
const files = readdirSync(DIR).filter((f) => /^\d{4}-\d{2}\.txt$/.test(f)).length;
console.log(`sitemap index: ${fetched} months fetched (${total} rows), ${files} months on disk`);
