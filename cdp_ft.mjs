#!/usr/bin/env node
// cdp_ft.mjs — fetch FT articles through Brave (with the free-ft extension) via CDP.
// Usage: node cdp_ft.mjs <url> [url...] [--out <dir>] [--port 9222] [--headless]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CDP, ensureBrave, fetchArticleWithRetry, ftSlug, HERE } from './ft_lib.mjs';

const args = process.argv.slice(2);
const urls = [];
let outDir = join(HERE, 'out');
let port = 9222;
let headless = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') outDir = args[++i];
  else if (args[i] === '--port') port = Number(args[++i]);
  else if (args[i] === '--headless') headless = true;
  else urls.push(args[i]);
}
if (urls.length === 0) {
  console.error('usage: node cdp_ft.mjs <url> [url...] [--out dir] [--port n] [--headless]');
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });

const wsUrl = await ensureBrave({ port, headless });
const cdp = new CDP(wsUrl);
await cdp.open();
console.error(`[cdp_ft] connected: ${wsUrl}`);

for (const url of urls) {
  const res = await fetchArticleWithRetry(cdp, url);
  if (!res.ok) {
    console.log(JSON.stringify({ url, ok: false, error: res.error }));
    continue;
  }
  const file = join(outDir, `${ftSlug(url)}.json`);
  writeFileSync(file, JSON.stringify(res.article, null, 2));
  const a = res.article ?? {};
  console.log(JSON.stringify({
    url, file, ok: true, challengeCleared: res.challengeCleared,
    title: a.title, paragraphs: a.paragraphCount, barrier: a.barrier,
    bodyChars: a.body?.length ?? 0,
  }));
}
cdp.close();
