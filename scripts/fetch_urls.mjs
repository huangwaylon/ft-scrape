#!/usr/bin/env node
// fetch_urls.mjs — fetch article URLs (dev tool): prints a summary per URL and writes
// <out>/<id>.md (and .json with --json). Same pipeline as the poll/backfill.
//
//   node scripts/fetch_urls.mjs <url> [url...] [--out out] [--headless] [--json]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openBrowser } from '../lib/browser.mjs';
import { articleToMarkdown } from '../lib/corpus.mjs';
import { articleStatus, fetchArticleWithRetry } from '../lib/page.mjs';
import { site, slugOf } from '../lib/site.mjs';
import { HERE } from '../lib/util.mjs';

const { values: args, positionals: urls } = parseArgs({ allowPositionals: true, options: {
  out: { type: 'string', default: join(HERE, 'out') }, headless: { type: 'boolean', default: false }, json: { type: 'boolean', default: false } } });
if (!urls.length) { console.error('usage: node scripts/fetch_urls.mjs <url> [url...] [--out dir] [--headless] [--json]'); process.exit(2); }
mkdirSync(args.out, { recursive: true });
const conn = await openBrowser({ port: 9222, headless: args.headless });
try {
  for (const url of urls) {
    const res = await fetchArticleWithRetry(conn, url, { site, label: 'fetch' });
    const a = res.article, id = slugOf(url) ?? url.replace(/[^a-z0-9]+/gi, '_').slice(-60);
    console.log(JSON.stringify({ url, status: articleStatus(res), error: res.error, title: a?.title, paragraphs: a?.paragraphCount, words: a?.jsonld?.wordCount, barrier: a?.barrier, timing: res.timing }));
    if (!a) continue;
    writeFileSync(join(args.out, `${id}.md`), articleToMarkdown(a, { source: 'fetch' }));
    if (args.json) writeFileSync(join(args.out, `${id}.json`), JSON.stringify(a, null, 2));
  }
} finally { conn.close(); }
