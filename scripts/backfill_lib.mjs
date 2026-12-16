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
