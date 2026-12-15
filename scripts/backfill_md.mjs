#!/usr/bin/env node
// backfill_md.mjs — convert existing articles/<date>/<uuid>.json records to
// markdown siblings using the same writer as poll.mjs --format md.
// Usage: node scripts/backfill_md.mjs [articlesDir]
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { articleToMarkdown, rebuildIndex } from '../md.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const outDir = process.argv[2] ?? join(HERE, '..', 'articles');

let converted = 0;
for (const d of readdirSync(outDir, { withFileTypes: true })) {
  if (!d.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(d.name)) continue;
  const dir = join(outDir, d.name);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    const a = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    const rss = a.rss ?? {};
    writeFileSync(join(dir, f.replace(/\.json$/, '.md')), articleToMarkdown(a, rss));
    converted++;
  }
}
const n = rebuildIndex(outDir);
console.log(`converted ${converted} json -> md; index lists ${n} articles`);
