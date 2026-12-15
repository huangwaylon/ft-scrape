#!/usr/bin/env node
// refile_by_pubdate.mjs — one-off migration: move articles/<fetch-date>/<slug>.{md,json}
// into articles/<publication-date>/ (from the md frontmatter), then rebuild the index.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pubDateDir, rebuildIndex } from '../md.mjs';

const outDir = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'articles');
let moved = 0;
for (const d of readdirSync(outDir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))) {
  for (const f of readdirSync(join(outDir, d)).filter((f) => f.endsWith('.md'))) {
    const text = readFileSync(join(outDir, d, f), 'utf8');
    const published = text.match(/^published: "(.*)"$/m)?.[1];
    const rssPub = text.match(/^rss_pub_date: "(.*)"$/m)?.[1];
    const target = pubDateDir({ published }, { pubDate: rssPub }, new Date(`${d}T00:00:00Z`));
    if (target === d) continue;
    mkdirSync(join(outDir, target), { recursive: true });
    for (const ext of ['.md', '.json']) {
      const src = join(outDir, d, f.replace(/\.md$/, ext));
      if (existsSync(src)) renameSync(src, join(outDir, target, f.replace(/\.md$/, ext)));
    }
    moved++;
  }
  if (readdirSync(join(outDir, d)).length === 0) rmdirSync(join(outDir, d));
}
console.log(`moved ${moved}; index lists ${rebuildIndex(outDir)} articles`);
