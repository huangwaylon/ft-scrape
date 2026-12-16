#!/usr/bin/env node
// backfill_shard.mjs — fetch one deterministic shard (fnv1a(id) % of == shard) of:
//   1. listing items: index/<section>.jsonl entries published >= --since, newest first
//   2. sweep items (--sweep 1): every article in the archive sitemaps (index/sitemap/*.txt)
//      that no listing covers, oldest lastmod first. Every article with text is kept; its
//      frontmatter records the profile sections whose tag id is in its HTML (may be none).
//      Pages without article text (video/podcast/interactive) are recorded 'nobody'.
//
//   node scripts/backfill_shard.mjs --shard 0 --of 4 [--sections all] [--since <profile>]
//       [--budget-minutes 50] [--concurrency 4] [--sweep 1] [--staging dir]
//
// Writes --staging (default backfill-out/shard-<k>/): articles/YYYY/MM/DD/<id>.md,
// state.tsv (this run's state lines; merge_shard_state.mjs appends them to
// state/shard-<k>.tsv) and summary.json. Done = ids in the corpus manifests + terminal
// state. Logs counts and titles only (the repo is public).
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openBrowser } from '../lib/browser.mjs';
import { articleToMarkdown, corpusIds, pubDateDir } from '../lib/corpus.mjs';
import { articleStatus, CHALLENGE_RE, fetchArticleWithRetry } from '../lib/page.mjs';
import { dataDir, resolveSections, sectionTable, site, slugOf } from '../lib/site.mjs';
import { buildSlice, buildSweepSlice, parseState, stateLine, sweepSections } from '../lib/state.mjs';
import { cli, HERE, log as mklog, nextAttempt, readJsonl, sleep, TERMINAL, writeAtomic } from '../lib/util.mjs';

const args = cli({ shard: undefined, of: 4, sections: 'all', since: site.since, 'budget-minutes': 50, concurrency: 4, sweep: '1', staging: undefined });
const SHARD = Number(args.shard), OF = Number(args.of);
if (!Number.isInteger(SHARD) || SHARD < 0 || SHARD >= OF) { console.error(`bad --shard ${args.shard} (of ${OF})`); process.exit(2); }
const SINCE = args.since;
const BUDGET_MS = Number(args['budget-minutes']) * 60_000;
// Articles in flight per runner, each in its own cookie jar. 4 is the per-IP ceiling on CI:
// 8/12 in flight give the same throughput plus failures. Shards stay few (shared runner pool).
const CONCURRENCY = Math.max(1, Number(args.concurrency));
const STAGING = args.staging ?? join(HERE, 'backfill-out', `shard-${SHARD}`);
const log = mklog(`[shard ${SHARD}]`);
const TABLE = sectionTable();
const SECTIONS = new Set(resolveSections(args.sections));

// ---------- what is already done ----------
const done = corpusIds(dataDir('articles')); // the manifests are in the fetch jobs' sparse checkout
const stateTexts = existsSync(dataDir('state'))
  ? readdirSync(dataDir('state')).filter((f) => /^shard-\d+\.tsv$/.test(f)).map((f) => readFileSync(dataDir('state', f), 'utf8'))
  : [];
mkdirSync(join(STAGING, 'articles'), { recursive: true });
const stagingState = join(STAGING, 'state.tsv');
if (existsSync(stagingState)) stateTexts.push(readFileSync(stagingState, 'utf8')); // resume a killed run
const state = parseState(stateTexts);
for (const [slug, r] of state) if (TERMINAL.has(r.status)) done.add(slug);

// ---------- the queue ----------
const entries = [], indexed = new Set();
for (const { name } of TABLE) {
  for (const item of readJsonl(dataDir('index', `${name}.jsonl`))) {
    const slug = slugOf(item.url);
    if (slug) indexed.add(slug);
    if (SECTIONS.has(name)) entries.push({ section: name, item });
  }
}
const listing = buildSlice(entries, { since: SINCE, shard: SHARD, of: OF, slugOf, promoRe: site.promoTitleRe })
  .filter((it) => !done.has(it.slug)).map((it) => ({ ...it, kind: 'listing' }));
let sweep = [];
if (args.sweep !== '0') {
  const dir = dataDir('index', 'sitemap');
  const rows = existsSync(dir) ? readdirSync(dir).filter((f) => /^\d{4}-\d{2}\.txt$/.test(f))
    .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').map((l) => { const [slug, lastmod] = l.split(' '); return { slug, lastmod }; })) : [];
  const exclude = new Set([...done, ...indexed]);
  sweep = buildSweepSlice(rows, { shard: SHARD, of: OF, exclude }).map((it) => ({ ...it, kind: 'sweep', url: site.articleUrl(it.slug) }));
}
const queue = [...listing, ...sweep]; // listing items first: all relevant
log(`listing todo ${listing.length}, sweep todo ${sweep.length}, done ${done.size}, ${CONCURRENCY} in flight`);

// On a loaded sweep page: which section tag ids are in the HTML, is it a live blog, and is
// it a genuine site page (not a challenge interstitial or error shell) — only then may a
// page without a body be settled as 'nobody'.
const SWEEP_JS = `(() => {
  const h = document.documentElement.outerHTML;
  const ids = ${JSON.stringify(TABLE.map((r) => r.id).filter(Boolean))}.filter((i) => h.includes(i));
  const ld = [...document.querySelectorAll('script[type="application/ld+json"]')].map((x) => x.textContent).join(' ');
  const live = /LiveBlogPosting/.test(ld) || !!document.querySelector(${JSON.stringify(site.extract.live)});
  const real = location.hostname === ${JSON.stringify(new URL(site.origin).hostname)}
    && !!document.querySelector('meta[property="og:title"]') && !new RegExp(${JSON.stringify(CHALLENGE_RE.source)}, 'i').test(document.title);
  return { ids, live, real };
})()`;

// ---------- fetch ----------
const counts = { listing: {}, sweep: {} };
let attempted = 0;
const saveSummary = () => writeAtomic(join(STAGING, 'summary.json'), { shard: SHARD, of: OF, remaining: queue.length - attempted, attempted, ...counts });
saveSummary(); // present even if the job is killed before the first article

async function handle(conn, it, w) {
  const isSweep = it.kind === 'sweep';
  const res = await fetchArticleWithRetry(conn, it.url, {
    site, label: `${SHARD}/w${w}`,
    ...(isSweep && {
      extraJs: SWEEP_JS, shellGraceMs: 5000,
      // a genuine, unchallenged page still without text after the grace period isn't an article
      settle: (r) => !!(r.extra?.real && !r.timing.challenge && !r.article?.barrier && !(r.article?.paragraphCount > 0)),
    }),
  });
  const a = res.article;
  const published = a?.published ?? (isSweep ? '' : it.datetime);
  const sections = isSweep ? (res.extra ? sweepSections(res.extra.ids, TABLE, { live: res.extra.live }) : []) : [it.section];
  const { status, attempts } = nextAttempt(res.settled ? 'nobody' : articleStatus(res), state.get(it.slug)?.attempts);
  if (status === 'ok') {
    const meta = { feed: sections[0] ?? site.name, title: isSweep ? a.title : it.title, pubDate: published || it.lastmod,
      sections, tags: a.tags ?? [], source: it.kind };
    const dir = join(STAGING, 'articles', pubDateDir(a, meta));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${it.slug}.md`), articleToMarkdown(a, meta));
  }
  const rec = { slug: it.slug, status, attempts, at: new Date().toISOString().slice(0, 16), published, sections };
  state.set(it.slug, rec);
  appendFileSync(stagingState, stateLine(rec) + '\n');
  counts[it.kind][status] = (counts[it.kind][status] ?? 0) + 1;
  attempted++;
  saveSummary();
  if (status !== 'nobody') log(`w${w} ${it.kind} ${status} ${it.slug} ${sections.join(',')} "${(a?.title ?? it.title ?? '').slice(0, 60)}"`);
  return status;
}

// Circuit breaker: Cloudflare sometimes escalates one runner's IP so even same-jar retries
// are re-challenged (CI: 30 ok, then 89 straight failures in 3 min). Failures burn items'
// lives, so when >= 12 of the last 16 outcomes failed every worker pauses (3, 6, 12 min);
// after 3 pauses without recovery the shard ends its round early (untouched items keep
// their lives; the next round runs on fresh runners with new IPs).
const breaker = { recent: [], trips: 0, pausedUntil: 0, stop: null };
function record(failed) {
  const b = breaker;
  b.recent.push(failed); if (b.recent.length > 16) b.recent.shift();
  if (!failed) { if (b.trips && b.recent.slice(-4).every((f) => !f)) b.trips = 0; return; }
  if (b.pausedUntil > Date.now() || b.recent.length < 16 || b.recent.filter(Boolean).length < 12) return;
  b.trips++; b.recent.length = 0;
  if (b.trips > 3) { b.stop = 'circuit breaker: still failing after 3 pauses'; return; }
  const mins = 3 * 2 ** (b.trips - 1);
  b.pausedUntil = Date.now() + mins * 60_000;
  log(`circuit breaker trip ${b.trips}: pausing ${mins} min`);
}

const startedAt = Date.now();
let conn = null;
try {
  if (queue.length) {
    conn = await openBrowser({ port: 9222 });
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async (_, w) => {
      await sleep(w * 1500); // stagger the first navigations
      while (next < queue.length && !breaker.stop) {
        if (Date.now() - startedAt > BUDGET_MS) return;
        while (breaker.pausedUntil > Date.now() && !breaker.stop) await sleep(Math.min(5000, breaker.pausedUntil - Date.now()));
        if (breaker.stop) return;
        const it = queue[next++];
        let status = 'failed';
        try { status = await handle(conn, it, w); }
        catch (e) { log(`w${w} error ${it.slug}: ${e.message}`); } // left for the next round
        record(status !== 'ok' && status !== 'nobody');
        await sleep(1500);
      }
    }));
    if (breaker.stop) log(`ending round early — ${breaker.stop}`);
    else if (Date.now() - startedAt > BUDGET_MS) log('budget exhausted');
  }
} finally {
  conn?.close();
  saveSummary();
}
log(`done: ${JSON.stringify({ remaining: queue.length - attempted, attempted, ...counts })}`);
