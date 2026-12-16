#!/usr/bin/env node
// index_crawl.mjs — build the article index (url, title, standfirst, tag, datetime) of each
// section by paging its listing (site.listing). Metadata only; bodies are fetched by backfill.
//
//   node scripts/index_crawl.mjs [--sections all] [--since <profile>] [--max-pages 600]
//       [--concurrency 4] [--delay 1500] [--print-incomplete]
//
// Writes index/<section>.jsonl (deduped by url) and index/state.json (resume point). A section
// is done when it reaches --since, its listing ends (two rendered-but-empty pages), --max-pages or the
// site's pagination cap; done sections only get a head refresh (new articles at the top).
// --print-incomplete: print the comma list of not-done sections and exit (for the workflow).
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { cookieJar, openBrowser } from '../lib/browser.mjs';
import { loadListing } from '../lib/page.mjs';
import { dataDir, resolveSections, site } from '../lib/site.mjs';
import { cli, log as mklog, readJsonl, sleep, writeAtomic } from '../lib/util.mjs';

const args = cli({ sections: 'all', since: site.since, 'max-pages': 600, concurrency: 4, delay: 1500, 'print-incomplete': false });
const SECTIONS = resolveSections(args.sections);
const SINCE = args.since, MAX_PAGES = Number(args['max-pages']), CONCURRENCY = Math.max(1, Number(args.concurrency));
const DELAY = Number(args.delay);
const DIR = dataDir('index');
const STATE_FILE = `${DIR}/state.json`;
mkdirSync(DIR, { recursive: true });
const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {};
const isDone = (s) => state[s]?.done && state[s].since <= SINCE;
if (args['print-incomplete']) { console.log(SECTIONS.filter((s) => !isDone(s)).join(',')); process.exit(0); }
const saveState = () => writeAtomic(STATE_FILE, state);
const log = mklog('[index]');
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout ${ms}ms`)), ms))]);
const conn = await openBrowser({ port: 9224 });

// One listing page, in its own cookie jar reused across up to 5 attempts (a challenged load
// leaves the clearance its retry needs). Returns the page, or null if it never rendered —
// a blank/challenged page is NOT an empty listing (that once marked every section done).
async function loadPage(section, page) {
  const url = site.listing.pageUrl(section, page);
  const jar = cookieJar(conn);
  let v = null;
  try {
    for (let attempt = 1; attempt <= 5; attempt++) {
      let cdp = conn.cdp;
      try {
        const got = await jar.get();
        cdp = got.cdp;
        v = await withTimeout(loadListing(cdp, url, { site, context: got.ctx }), 120000);
        if (v.items.length || v.capped) return v;
        if (v.loaded && attempt >= 2) return v; // rendered but empty twice: believable
        log(`${section} p${page} attempt ${attempt}: ${v.loaded ? 'empty' : 'never loaded'} ("${v.title}")`);
        await sleep(v.loaded ? 3000 * attempt : 300);
      } catch (e) {
        log(`${section} p${page} attempt ${attempt} failed: ${e.message}`);
        v = null;
        jar.drop(); // a hung page may still hold the old jar: start the next attempt fresh
        await jar.failed(cdp);
        await sleep(3000 * attempt);
      }
    }
  } finally { await jar.dispose(); }
  return v?.loaded ? v : null;
}

function record(section, page, v, file, seen) {
  let added = 0;
  for (const it of v.items) {
    if (!site.articleUrlRe.test(it.url) || seen.has(it.url)) continue;
    seen.add(it.url);
    appendFileSync(file, JSON.stringify({ section, page, ...it }) + '\n');
    added++;
  }
  return added;
}
const oldest = (file) => readJsonl(file).map((x) => x.datetime).filter(Boolean).sort()[0] ?? '?';

for (const section of SECTIONS) {
  const file = `${DIR}/${section}.jsonl`;
  const seen = new Set(readJsonl(file).map((x) => x.url));
  const st = state[section] ??= { lastPage: 0, done: false, since: SINCE };
  if (isDone(section)) {
    // head refresh: page from the top until a page adds nothing new
    for (let page = 1; page <= 20; page++) {
      const v = await loadPage(section, page);
      if (!v) break;
      const added = record(section, page, v, file, seen);
      log(`${section} head p${page}: ${added} new`);
      if (!added) break;
      await sleep(DELAY);
    }
    continue;
  }
  st.done = false; st.since = SINCE;
  let page = st.lastPage + 1, emptyStreak = 0, stop = false;
  while (page <= MAX_PAGES && !stop) {
    // a batch of pages concurrently (staggered), recorded in page order
    const batch = Array.from({ length: Math.min(CONCURRENCY, MAX_PAGES - page + 1) }, (_, i) => page + i);
    const pages = await Promise.all(batch.map((p, i) => sleep(i * 700).then(() => loadPage(section, p))));
    for (const [i, p] of batch.entries()) {
      const v = pages[i];
      // never rendered: stop so the next run resumes here (URL dedupe makes refetching free)
      if (!v) { log(`${section} p${p}: giving up for now`); stop = true; break; }
      if (v.capped) { Object.assign(st, { done: true, cappedAt: p }); log(`${section}: pagination cap at p${p} (oldest ${oldest(file)})`); stop = true; break; }
      const added = record(section, p, v, file, seen);
      const dated = v.items.map((x) => x.datetime).filter(Boolean).sort();
      log(`${section} p${p}: ${v.items.length} items, ${added} new, ${dated[0] ?? '?'} .. ${dated.at(-1) ?? '?'}`);
      st.lastPage = p;
      emptyStreak = v.items.length ? 0 : emptyStreak + 1;
      if (emptyStreak >= 2) { Object.assign(st, { done: true, exhaustedAt: p }); log(`${section}: listing ends at p${p}`); stop = true; break; }
      if (dated[0] && dated[0] < SINCE) { st.done = true; log(`${section}: reached ${SINCE}`); stop = true; break; }
    }
    saveState();
    page = batch.at(-1) + 1;
    if (!stop) await sleep(DELAY);
  }
  if (!st.done && !stop) { Object.assign(st, { done: true, cappedAt: page }); log(`${section}: hit --max-pages ${MAX_PAGES}`); }
  saveState();
}
conn.close();
process.exit(0);
