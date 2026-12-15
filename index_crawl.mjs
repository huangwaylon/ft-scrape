#!/usr/bin/env node
// index_crawl.mjs — build an article INDEX (url, title, standfirst, tag, datetime) for FT stream
// sections by paging through their public stream pages in a clean Brave profile (index-profile/,
// no unlock extension). Metadata only: article bodies are not fetched here.
//
// Usage: node index_crawl.mjs [--sections equities,unhedged,alphaville] [--since 2024-01-01]
//                             [--delay 4000] [--max-pages 400]
// Output: index/<section>.jsonl (one item per line, deduped by url), index/state.json (resume point)
// Safe to re-run: resumes each section from its last completed page.
import { readFileSync, writeFileSync, renameSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HERE, CDP, sleep, ensureBrave } from './ft_lib.mjs';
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
// Atomic write: a kill mid-write must not corrupt the resume state.
const saveState = () => {
  writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state, null, 2));
  renameSync(STATE_FILE + '.tmp', STATE_FILE);
};

// Clean profile, no unlock extension (FT_NO_EXTENSION=1). Locally this launches
// Brave via FT_BROWSER_BIN default; on CI set FT_BROWSER_BIN=/usr/bin/google-chrome.
async function wsUrl() {
  return ensureBrave({ port: PORT });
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
  // Skip lines that fail to parse (partial writes, corruption) instead of dying.
  const seen = new Set(existsSync(file)
    ? readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
        try { return [JSON.parse(l).url]; } catch { return []; }
      }) : []);
  const st = state[section] ??= { lastPage: 0, done: false, since: SINCE };
  if (st.done && st.since <= SINCE) {
    // Head refresh: the archive is complete; pick up articles published since
    // the last crawl by paging from the top until a page adds nothing new.
    for (let page = 1; page <= 20; page++) {
      const v = await loadPage(section, page);
      if (!v) break;
      const { added } = record(section, page, v, file, seen);
      log(`${section} head p${page}: ${added} new`);
      if (added === 0) break;
      await sleep(DELAY);
    }
    continue;
  }
  if (st.since > SINCE) st.done = false; // extending further back
  st.since = SINCE;

  let page = st.lastPage + 1, emptyStreak = 0;
  while (page <= MAX_PAGES) {
    const v = await loadPage(section, page);
    if (!v) { log(`${section} p${page}: giving up for now (re-run to resume)`); break; }
    const { items, added } = record(section, page, v, file, seen);
    const dated = items.map((x) => x.datetime).filter(Boolean).sort();
    log(`${section} p${page}: ${items.length} items, ${added} new, ${dated[0] ?? '?'} .. ${dated.at(-1) ?? '?'}`);
    st.lastPage = page;
    saveState();

    emptyStreak = items.length ? 0 : emptyStreak + 1;
    if (emptyStreak >= 2) {
      // Empty even after retries, twice running: the stream ends (or FT caps
      // pagination) here. Mark done so self-chained runs terminate.
      st.done = true; st.exhaustedAt = page; saveState();
      log(`${section}: stream exhausted at p${page} (oldest ${oldest(file)}), stopping`); break;
    }
    if (dated.length && dated[0] < SINCE) { st.done = true; saveState(); log(`${section}: reached ${SINCE}`); break; }
    page++;
    await sleep(DELAY);
  }
  if (!st.done && page > MAX_PAGES) {
    // Hit the page cap without reaching SINCE or exhausting the stream: mark
    // done so self-chained runs terminate instead of no-oping forever.
    st.done = true; st.cappedAt = page; saveState();
    log(`${section}: hit page cap (${MAX_PAGES}), marking done (cappedAt ${page})`);
  }
}
cdp.close();
process.exit(0);

async function loadPage(section, page) {
    const url = `https://www.ft.com/${section}${page > 1 ? `?page=${page}` : ''}`;
    // An empty page on CI is almost always a CF challenge that didn't clear in
    // time (it alternated with good pages ~every other page), not the end of
    // the stream: retry it in a fresh tab before believing it.
    let v = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        v = await withTimeout(loadStream(cdp, url), 120000);
        if (v.items.length > 0) break;
        log(`${section} p${page} attempt ${attempt}: empty ("${v.title}"), retrying`);
      } catch (e) {
        log(`${section} p${page} attempt ${attempt} failed: ${e.message}`);
        v = null;
        await reconnect().catch((err) => log(`reconnect failed: ${err.message}`));
      }
      await sleep(5000 * attempt);
    }
    return v;
}

function record(section, page, v, file, seen) {
  const items = v.items.filter((x) => /\/content\/[0-9a-f-]{36}$/.test(x.url));
  let added = 0;
  for (const it of items) {
    if (seen.has(it.url)) continue;
    seen.add(it.url);
    appendFileSync(file, JSON.stringify({ section, page, ...it }) + '\n');
    added++;
  }
  return { items, added };
}

function oldest(file) {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean)
    .map((l) => JSON.parse(l).datetime).filter(Boolean).sort()[0] ?? '?';
}
