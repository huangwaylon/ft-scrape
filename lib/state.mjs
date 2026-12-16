// state.mjs — backfill shard slicing and state (pure helpers; unit-tested).
import { MAX_LIVES, TERMINAL } from './util.mjs';

// FNV-1a 32-bit — a stable shard key across runs and machines.
export function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
}
const inShard = (slug, shard, of) => fnv1a(slug) % of === shard;

// This shard's listing items (entries: [{section, item}]), published >= since, newest first.
// An article listed in several sections is kept once, under its first section.
export function buildSlice(entries, { since, shard, of, slugOf, promoRe }) {
  const bySlug = new Map();
  for (const { section, item } of entries) {
    if (!item?.url || !item.datetime || item.datetime < since || promoRe?.test(item.title ?? '')) continue;
    const slug = slugOf(item.url);
    if (!slug || bySlug.has(slug) || !inShard(slug, shard, of)) continue;
    bySlug.set(slug, { slug, url: item.url.split('?')[0], section, title: item.title, datetime: item.datetime });
  }
  return [...bySlug.values()].sort((a, b) => (a.datetime < b.datetime ? 1 : -1));
}

// This shard's sitemap candidates ({slug, lastmod} rows) minus `exclude`, OLDEST lastmod
// first: those were last touched before the listings' cap dates, the likeliest gap articles.
export function buildSweepSlice(rows, { shard, of, exclude }) {
  const seen = new Set(), out = [];
  for (const { slug, lastmod } of rows) {
    if (!slug || seen.has(slug) || exclude.has(slug) || !inShard(slug, shard, of)) continue;
    seen.add(slug);
    out.push({ slug, lastmod: lastmod ?? '' });
  }
  return out.sort((a, b) => (a.lastmod < b.lastmod ? -1 : a.lastmod > b.lastmod ? 1 : (a.slug < b.slug ? -1 : 1)));
}

// Sections (profile order) whose tag id is on the page. Live blogs are never members.
export function sweepSections(idsOnPage, table, { live = false } = {}) {
  if (live) return [];
  const ids = new Set(idsOnPage);
  return table.filter((r) => r.id && ids.has(r.id)).map((r) => r.name);
}

// Shard state: append-only TSV (state/shard-<k>.tsv), one line per attempt:
//   slug, status, attempts, at, published (YYYY-MM-DD), sections (comma list).
// Order-independent (a conflict union may sort the lines): per slug a terminal status beats
// a retryable one, then the later `at`, then the higher attempt count.
export function stateLine({ slug, status, attempts = 0, at, published = '', sections = [] }) {
  return [slug, status, attempts, at, (published ?? '').slice(0, 10), sections.join(',')].join('\t');
}
export function parseState(texts) {
  const out = new Map();
  for (const line of texts.join('\n').split('\n')) {
    const [slug, status, attempts, at, published, sections] = line.split('\t');
    if (!slug || !status || !at) continue; // blank/garbled
    const r = { slug, status, attempts: Number(attempts) || 0, at, published: published ?? '', sections: sections ? sections.split(',') : [] };
    const p = out.get(slug);
    const rank = (x) => [TERMINAL.has(x.status) ? 1 : 0, x.at, x.attempts];
    if (!p || cmp(rank(r), rank(p)) >= 0) out.set(slug, r);
  }
  return out;
}
const cmp = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1; return 0; };

// Poll: feed items worth fetching — not in the corpus, not fetched OK, lives left.
export const pollTodo = (items, seen, existing, max = Infinity) => items
  .filter((it) => !existing.has(it.slug) && !seen[it.slug]?.ok && (seen[it.slug]?.attempts ?? 0) < MAX_LIVES)
  .slice(0, max);

// Circuit breaker over recent fetch outcomes, for an escalated runner IP that fails nearly
// everything (smoke run: 89 straight failures) — not for the normal ~25-30% bursty failure
// rate: at 12/16 it tripped every ~4 min on every shard (~70% of runner time paused) with no
// gain in success rate per attempt (CI, 2026-12-16). When >= `fails` of the last `window`
// outcomes failed: pause (3, 6, 12 min); after `maxTrips` pauses without recovery (4 straight
// successes) set `stop`, so the shard ends its round early.
export function makeBreaker({ window = 16, fails = 15, maxTrips = 3, now = Date.now } = {}) {
  const b = { recent: [], trips: 0, pausedUntil: 0, stop: null };
  b.record = (failed) => {
    b.recent.push(failed); if (b.recent.length > window) b.recent.shift();
    if (!failed) { if (b.trips && b.recent.slice(-4).every((f) => !f)) b.trips = 0; return null; }
    if (b.pausedUntil > now() || b.recent.length < window || b.recent.filter(Boolean).length < fails) return null;
    b.trips++; b.recent.length = 0;
    if (b.trips > maxTrips) { b.stop = `circuit breaker: still failing after ${maxTrips} pauses`; return null; }
    const mins = 3 * 2 ** (b.trips - 1);
    b.pausedUntil = now() + mins * 60_000;
    return mins; // caller logs the pause
  };
  return b;
}
