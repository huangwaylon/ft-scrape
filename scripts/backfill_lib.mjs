// backfill_lib.mjs — pure helpers for backfill_shard.mjs (unit-tested in test/unit.test.mjs).
import { ftSlug } from '../ft_lib.mjs';

// FNV-1a 32-bit — stable across runs and machines.
export function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
}

// FT house ads that appear as stream teasers (e.g. alphaville's "Black Friday
// Sale Now On"): not articles. Deliberately narrow — real posts mention sales too.
export const PROMO_TITLE_RE = /^(black friday|cyber monday|summer|spring|winter|flash) sale\b|\bswag (shop|store)\b/i;

// This shard's slice of the index: items with datetime >= since and
// fnv1a(slug) % of == shard, newest first. `entries` is [{section, item}].
// One article is often listed in several sections (markets AND equities):
// keep only its first occurrence so it is fetched once, not once per section.
export function buildSlice(entries, { since, shard, of }) {
  const bySlug = new Map();
  for (const { section, item } of entries) {
    if (!item?.url || !item.datetime || item.datetime < since) continue;
    if (PROMO_TITLE_RE.test(item.title ?? '')) continue;
    const slug = ftSlug(item.url);
    if (bySlug.has(slug) || fnv1a(slug) % of !== shard) continue;
    bySlug.set(slug, { slug, url: item.url.split('?')[0], section, title: item.title, datetime: item.datetime });
  }
  return [...bySlug.values()].sort((a, b) => (a.datetime < b.datetime ? 1 : -1));
}

// Union of shard state files ({slug: {status, attempts, at, ...}}), restricted
// to `slugs`. When several files know a slug (stale files from an earlier
// shard count), the most recent entry (`at`) wins, not the last file read.
export function mergeShardStates(states, slugs) {
  const out = {};
  for (const st of states) {
    for (const [slug, v] of Object.entries(st ?? {})) {
      if (!slugs.has(slug)) continue;
      if (!out[slug] || String(v?.at ?? '') >= String(out[slug].at ?? '')) out[slug] = v;
    }
  }
  return out;
}

// ---------- sitemap sweep ----------
// Sweep state is a compact append-only TSV per shard (state/sweep-shard-<k>.tsv), one line
// per attempt: slug, status, attempts, at, published (YYYY-MM-DD), sections (comma list).
// Within a file the last line for a slug wins; across files (after a shard-count change)
// a terminal status beats a retryable one, then the later `at`.
// 'offsection'/'old' are from the first sweep design (discarding); kept terminal for compat.
export const SWEEP_TERMINAL = new Set(['ok', 'nobody', 'gaveup', 'offsection', 'old']);
export function sweepLine({ slug, status, attempts = 0, at, published = '', sections = [] }) {
  return [slug, status, attempts, at, (published ?? '').slice(0, 10), sections.join(',')].join('\t');
}
export function parseSweepTsv(texts) {
  const out = new Map();
  for (const text of texts) {
    const mine = new Map();
    for (const line of text.split('\n')) {
      const [slug, status, attempts, at, published, sections] = line.split('\t');
      if (!slug || !status || !/^[0-9a-f-]{36}$/.test(slug)) continue; // blank/garbled lines
      mine.set(slug, { slug, status, attempts: Number(attempts) || 0, at: at ?? '', published: published ?? '', sections: sections ? sections.split(',') : [] });
    }
    for (const [slug, r] of mine) {
      const prev = out.get(slug);
      const better = !prev
        || (SWEEP_TERMINAL.has(r.status) && !SWEEP_TERMINAL.has(prev.status))
        || (SWEEP_TERMINAL.has(r.status) === SWEEP_TERMINAL.has(prev.status) && r.at >= prev.at);
      if (better) out.set(slug, r);
    }
  }
  return out;
}

// This shard's sweep candidates: sitemap rows ("<slug> <lastmod>") not excluded, in this
// shard (same fnv1a split as buildSlice), OLDEST lastmod first — those were last touched
// before the listings' cap dates, so they're the likeliest gap articles.
export function buildSweepSlice(rows, { shard, of, exclude }) {
  const seen = new Set(), out = [];
  for (const { slug, lastmod } of rows) {
    if (seen.has(slug) || exclude.has(slug) || fnv1a(slug) % of !== shard) continue;
    seen.add(slug);
    out.push({ slug, lastmod: lastmod ?? '' });
  }
  return out.sort((a, b) => (a.lastmod < b.lastmod ? -1 : a.lastmod > b.lastmod ? 1 : (a.slug < b.slug ? -1 : 1)));
}

// Sections (in sections.txt order) whose concept id is on the page. Live blogs carry the
// markets id without being in its listing (CI probe): never members.
export function sweepSections(idsOnPage, table, { live = false } = {}) {
  if (live) return [];
  const ids = new Set(idsOnPage);
  return table.filter((r) => r.concept && ids.has(r.concept)).map((r) => r.name);
}
