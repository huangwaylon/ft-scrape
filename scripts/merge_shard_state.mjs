#!/usr/bin/env node
// merge_shard_state.mjs <shard-dir> — append a shard artifact's state lines (state.tsv) to
// the committed state/shard-<k>.tsv. Append-only: never overwrites newer committed state
// (a queued run pinned to an old commit once wiped ~4,600 entries by copying over).
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { dataDir } from '../lib/site.mjs';

const dir = process.argv[2];
const src = `${dir}/state.tsv`;
if (!existsSync(src)) process.exit(0);
const target = dataDir('state', `${basename(dir.replace(/\/$/, ''))}.tsv`); // shard-N.tsv
const text = existsSync(target) ? readFileSync(target, 'utf8') : '';
const have = new Set(text.split('\n'));
const add = readFileSync(src, 'utf8').split('\n').filter((l) => l && !have.has(l));
if (add.length) appendFileSync(target, (text && !text.endsWith('\n') ? '\n' : '') + add.join('\n') + '\n');
console.log(`${target}: +${add.length} lines`);
