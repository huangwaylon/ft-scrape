#!/usr/bin/env node
// merge_shard_state.mjs <shard-dir> — fold one shard artifact's state into the committed
// state/ files instead of overwriting them. A shard's files are computed from the state
// it checked out; if anything was committed since (another round, a queued run pinned to
// an older commit), a plain copy would silently drop those entries (2026-12-16: a stale
// queued run's merge wiped ~4,500 'ok' entries). So:
//   state.json -> state/backfill-<shard>.json : per slug, the entry with the later `at` wins
//   sweep.tsv  -> state/sweep-<shard>.tsv     : append the shard's lines the file lacks
//                                              (parseSweepTsv resolves duplicates on read)
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';

const dir = process.argv[2];
const k = basename(dir.replace(/\/$/, '')); // shard-N
const write = (f, s) => { writeFileSync(f + '.tmp', s); renameSync(f + '.tmp', f); };

const sj = join(dir, 'state.json');
if (existsSync(sj)) {
  const target = join('state', `backfill-${k}.json`);
  const merged = existsSync(target) ? JSON.parse(readFileSync(target, 'utf8')) : {};
  let taken = 0;
  for (const [slug, v] of Object.entries(JSON.parse(readFileSync(sj, 'utf8')))) {
    const cur = merged[slug];
    if (!cur || String(v?.at ?? '') >= String(cur.at ?? '')) { merged[slug] = v; taken++; }
  }
  write(target, JSON.stringify(merged, null, 2));
  console.log(`${target}: ${taken} entries from ${k}, ${Object.keys(merged).length} total`);
}

const st = join(dir, 'sweep.tsv');
if (existsSync(st)) {
  const target = join('state', `sweep-${k}.tsv`);
  const have = existsSync(target) ? readFileSync(target, 'utf8') : '';
  const lines = new Set(have.split('\n'));
  const add = readFileSync(st, 'utf8').split('\n').filter((l) => l && !lines.has(l));
  write(target, have + (have && !have.endsWith('\n') ? '\n' : '') + (add.length ? add.join('\n') + '\n' : ''));
  console.log(`${target}: +${add.length} lines from ${k}`);
}
