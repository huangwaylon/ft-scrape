#!/usr/bin/env node
// sitemap_index.mjs — the sweep's candidate list: every article in the site's monthly archive
// sitemaps from --since on (plain HTTP, no browser). Archives are keyed by LAST-MODIFIED month
// with no section info, so months >= since are a superset of articles published >= since.
//
//   node scripts/sitemap_index.mjs [--since <profile since>] [--refresh-recent 2]
//
// Writes index/sitemap/YYYY-MM.txt: "<id> <lastmod YYYY-MM-DD>" per line, sorted. Months
// already on disk are skipped except the most recent --refresh-recent.
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, site, slugOf } from '../lib/site.mjs';
import { cli, sleep, UA, writeAtomic } from '../lib/util.mjs';

const args = cli({ since: site.since, 'refresh-recent': 2 });
const SINCE = args.since.slice(0, 7); // YYYY-MM (a full date would drop its own month)
const DIR = dataDir('index', 'sitemap');
mkdirSync(DIR, { recursive: true });

async function get(url) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA } });
      if (res.ok) return await res.text();
      console.log(`${url} -> HTTP ${res.status} (attempt ${attempt})`);
    } catch (e) { console.log(`${url} -> ${e.message} (attempt ${attempt})`); }
    await sleep(2000 * attempt);
  }
  throw new Error(`giving up on ${url}`);
}

const index = await get(site.sitemap.index);
const months = [...new Set([...index.matchAll(site.sitemap.archiveRe)].map(([, y, m]) => `${y}-${m.padStart(2, '0')}`))]
  .filter((ym) => ym >= SINCE).sort();
const recent = new Set(months.slice(-Number(args['refresh-recent'])));
let fetched = 0, total = 0;
for (const ym of months) {
  const out = join(DIR, `${ym}.txt`);
  if (existsSync(out) && !recent.has(ym)) continue;
  const xml = await get(site.sitemap.archiveUrl(...ym.split('-')));
  const rows = new Map();
  for (const [, url, lastmod] of xml.matchAll(/<url>\s*<loc>([^<]+)<\/loc>\s*(?:<lastmod>([^<]+)<\/lastmod>)?/g)) {
    const slug = slugOf(url);
    if (slug) rows.set(slug, (lastmod ?? '').slice(0, 10));
  }
  writeAtomic(out, [...rows].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([s, d]) => `${s} ${d}`).join('\n') + '\n');
  fetched++; total += rows.size;
  console.log(`${ym}: ${rows.size} articles`);
  await sleep(500);
}
console.log(`sitemap index: ${fetched} months fetched (${total} rows), ${readdirSync(DIR).filter((f) => f.endsWith('.txt')).length} on disk`);
