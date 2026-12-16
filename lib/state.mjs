// state.mjs — backfill shard slicing and state (pure helpers; unit-tested).
import { TERMINAL } from './util.mjs';

// FNV-1a 32-bit — a stable shard key across runs and machines.
export function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
}
export const inShard = (slug, shard, of) => fnv1a(slug) % of === shard;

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
// Within a file the last line for a slug wins; across files (after a shard-count change)
// a terminal status beats a retryable one, then the later `at`.
export function stateLine({ slug, status, attempts = 0, at, published = '', sections = [] }) {
  return [slug, status, attempts, at, (published ?? '').slice(0, 10), sections.join(',')].join('\t');
}
export function parseState(texts) {
  const out = new Map();
  for (const text of texts) {
    const mine = new Map();
    for (const line of text.split('\n')) {
      const [slug, status, attempts, at, published, sections] = line.split('\t');
      if (!slug || !status || !at) continue; // blank/garbled
      mine.set(slug, { slug, status, attempts: Number(attempts) || 0, at, published: published ?? '', sections: sections ? sections.split(',') : [] });
    }
    for (const [slug, r] of mine) {
      const prev = out.get(slug);
      const better = !prev || (TERMINAL.has(r.status) && !TERMINAL.has(prev.status))
        || (TERMINAL.has(r.status) === TERMINAL.has(prev.status) && r.at >= prev.at);
      if (better) out.set(slug, r);
    }
  }
  return out;
}
