#!/usr/bin/env node
// index_crawl.mjs — build an article INDEX (url, title, standfirst, tag, datetime) for FT stream
// sections by paging through their public stream pages in a clean Brave profile (index-profile/,
// no unlock extension). Metadata only: article bodies are not fetched here.
//
// Usage: node index_crawl.mjs [--sections equities,unhedged,alphaville] [--since 2024-01-01]
//                             [--delay 4000] [--max-pages 400]
// Output: index/<section>.jsonl (one item per line, deduped by url), index/state.json (resume point)
// Safe to re-run: resumes each section from its last completed page.
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HERE, CDP, sleep } from './ft_lib.mjs';
import { loadStream } from './stream_probe.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) =>
  a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1]]] : acc, []));
const SECTIONS = (args.sections ?? 'equities,unhedged,alphaville').split(',');
const SINCE = args.since ?? '2024-01-01';
const DELAY = Number(args.delay ?? 4000);
const MAX_PAGES = Number(args['max-pages'] ?? 400);
const PORT = 9224;

const DIR = join(HERE, 'index');
mkdirSync(DIR, { recursive: true });
const STATE_FILE = join(DIR, 'state.json');
const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {};
const saveState = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));

// ensure the clean-profile Brave from stream_probe.mjs is up (importing it doesn't launch)
async function wsUrl() {
  for (let i = 0; i < 3; i++) {
    try { return (await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()).webSocketDebuggerUrl; }
    catch { await sleep(1000); }
  }
  throw new Error(`no Brave on port ${PORT}: run "node stream_probe.mjs https://www.ft.com/equities" once to launch it`);
}

let cdp = new CDP(await wsUrl());
await cdp.open();
// a hung CDP call (closed tab/socket) must not stall the crawl: time out and reconnect
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout ${ms}ms`)), ms))]);
async function reconnect() {
  cdp.close();
  cdp = new CDP(await wsUrl());
  await cdp.open();
}
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);

for (const section of SECTIONS) {
  const file = join(DIR, `${section}.jsonl`);
  const seen = new Set(existsSync(file)
    ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).url) : []);
  const st = state[section] ??= { lastPage: 0, done: false, since: SINCE };
  if (st.done && st.since <= SINCE) { log(`${section}: already complete back to ${st.since}`); continue; }
  if (st.since > SINCE) st.done = false; // extending further back
  st.since = SINCE;

  let page = st.lastPage + 1, emptyStreak = 0;
  while (page <= MAX_PAGES) {
    const url = `https://www.ft.com/${section}${page > 1 ? `?page=${page}` : ''}`;
    let v = null;
    for (let attempt = 1; attempt <= 3 && !v; attempt++) {
      try { v = await withTimeout(loadStream(cdp, url), 90000); }
      catch (e) {
        log(`${section} p${page} attempt ${attempt} failed: ${e.message}`);
        await sleep(5000 * attempt);
        await reconnect().catch((err) => log(`reconnect failed: ${err.message}`));
      }
    }
    if (!v) { log(`${section} p${page}: giving up for now (re-run to resume)`); break; }

    const items = v.items.filter((x) => /\/content\/[0-9a-f-]{36}$/.test(x.url));
    let added = 0;
    for (const it of items) {
      if (seen.has(it.url)) continue;
      seen.add(it.url);
      appendFileSync(file, JSON.stringify({ section, page, ...it }) + '\n');
      added++;
    }
    const dated = items.map((x) => x.datetime).filter(Boolean).sort();
    log(`${section} p${page}: ${items.length} items, ${added} new, ${dated[0] ?? '?'} .. ${dated.at(-1) ?? '?'}`);
    st.lastPage = page;
    saveState();

    emptyStreak = items.length ? 0 : emptyStreak + 1;
    if (emptyStreak >= 2) { log(`${section}: two empty pages, stopping`); break; }
    if (dated.length && dated[0] < SINCE) { st.done = true; saveState(); log(`${section}: reached ${SINCE}`); break; }
    page++;
    await sleep(DELAY);
  }
}
cdp.close();
process.exit(0);
