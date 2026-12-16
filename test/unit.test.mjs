// Unit tests for the pure parts of the pipeline. Run: node --test test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { articleStatus, ftSlug, readJsonl } from '../ft_lib.mjs';
import { articleToMarkdown, pubDateDir, rebuildIndex } from '../md.mjs';
import { buildSlice, fnv1a, mergeShardStates, PROMO_TITLE_RE } from '../scripts/backfill_lib.mjs';
import { HERE, leanAllows } from '../ft_lib.mjs';

const U = (n) => `https://www.ft.com/content/${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

test('articleStatus: only a full, unbarriered, untruncated article is ok', () => {
  const art = (o) => ({ ok: true, article: { paragraphCount: 5, barrier: null, truncated: false, ...o } });
  assert.equal(articleStatus(art({})), 'ok');
  assert.equal(articleStatus(art({ truncated: true })), 'failed');
  assert.equal(articleStatus(art({ paragraphCount: 0 })), 'failed');
  assert.equal(articleStatus(art({ barrier: 'register' })), 'barrier');
  assert.equal(articleStatus(art({ barrier: 'register', paragraphCount: 0 })), 'barrier');
  assert.equal(articleStatus({ ok: false, error: 'empty-shell' }), 'failed');
  assert.equal(articleStatus({ ok: true, article: null }), 'failed');
});

test('ftSlug extracts the content uuid', () => {
  assert.equal(ftSlug(U(1) + '?x=1'), '00000001-0000-4000-8000-000000000000');
});

test('readJsonl skips blank and corrupt lines; missing file is empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ft-'));
  const f = join(dir, 'x.jsonl');
  writeFileSync(f, '{"a":1}\n\n{"a":2\n{"a":3}\n');
  assert.deepEqual(readJsonl(f), [{ a: 1 }, { a: 3 }]);
  assert.deepEqual(readJsonl(join(dir, 'nope.jsonl')), []);
});

test('fnv1a matches the reference FNV-1a 32-bit values', () => {
  assert.equal(fnv1a(''), 0x811c9dc5);
  assert.equal(fnv1a('a'), 0xe40c292c);
  assert.equal(fnv1a('foobar'), 0xbf9cf968);
});

test('buildSlice: dedupes articles listed in several sections, filters by date, sorts newest first', () => {
  const entries = [
    { section: 'markets', item: { url: U(1), title: 'one', datetime: '2024-01-02' } },
    { section: 'equities', item: { url: U(1) + '?ref=x', title: 'one', datetime: '2024-01-02' } },
    { section: 'markets', item: { url: U(2), title: 'two', datetime: '2024-03-01' } },
    { section: 'markets', item: { url: U(3), title: 'old', datetime: '2020-01-01' } },
    { section: 'markets', item: { url: U(4), title: 'undated' } },
  ];
  const slice = buildSlice(entries, { since: '2021-12-01', shard: 0, of: 1 });
  assert.deepEqual(slice.map((x) => [x.slug.slice(0, 8), x.section]), [['00000002', 'markets'], ['00000001', 'markets']]);
  assert.ok(!slice[1].url.includes('?'));
});

test('buildSlice: shards partition the index exactly once', () => {
  const entries = Array.from({ length: 200 }, (_, i) => ({ section: 's', item: { url: U(i), datetime: '2024-01-01' } }));
  const all = [0, 1, 2, 3, 4].flatMap((shard) => buildSlice(entries, { since: '2021-12-01', shard, of: 5 }).map((x) => x.slug));
  assert.equal(all.length, 200);
  assert.equal(new Set(all).size, 200);
});

test('mergeShardStates: newest entry wins regardless of file order; restricted to slice', () => {
  const stale = { a: { status: 'failed', attempts: 2, at: '2026-12-01T00:00:00Z' }, z: { status: 'ok', at: '2026-12-01' } };
  const fresh = { a: { status: 'ok', attempts: 2, at: '2026-12-10T00:00:00Z' } };
  const slugs = new Set(['a']);
  assert.deepEqual(mergeShardStates([fresh, stale], slugs), { a: fresh.a });
  assert.deepEqual(mergeShardStates([stale, fresh], slugs), { a: fresh.a });
});

test('pubDateDir: YYYY/MM/DD of the UTC date, falls back to rss/now', () => {
  assert.equal(pubDateDir({ published: '2024-03-06T00:30:00+01:00' }), '2024/03/05');
  assert.equal(pubDateDir({}, { pubDate: 'Tue, 15 Dec 2026 10:00:00 GMT' }), '2026/12/15');
  assert.equal(pubDateDir({}, {}, new Date('2025-01-02T03:00:00Z')), '2025/01/02');
});

test('articleToMarkdown: safe frontmatter, title, media, body paragraphs', () => {
  const md = articleToMarkdown({
    title: 'He said "hi"', url: U(1), published: '2024-01-01T00:00:00Z', barrier: null,
    jsonld: { wordCount: 900 }, paragraphCount: 2, body: 'First.\n\nSecond.',
    media: [{ src: 'https://images.ft.com/x.jpg', alt: 'chart', caption: 'Source: FT' }],
    fetchedAt: '2024-01-01T01:00:00Z',
  }, { feed: 'markets' });
  assert.match(md, /^title: "He said \\"hi\\""$/m);
  assert.match(md, /^barrier: null$/m);
  assert.match(md, /^feed: "markets"$/m);
  assert.match(md, /^# He said "hi"$/m);
  assert.match(md, /!\[chart\]\(https:\/\/images\.ft\.com\/x\.jpg\)\n\*Source: FT\*/);
  assert.match(md, /First\.\n\nSecond\.\n/);
});

test('rebuildIndex: YYYY/MM/DD tree, manifests, READMEs at every level, legacy dirs migrated', async () => {
  const { walkArticles } = await import('../md.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'ft-'));
  const put = (rel, title, rss = { feed: 'markets' }) => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), articleToMarkdown({ title, published: '2024-01-05T09:00:00Z', jsonld: { wordCount: 500 }, paragraphCount: 3 }, rss)); };
  put('2024/01/05/a.md', 'Alpha [x]', { feed: 'markets', sections: ['markets', 'equities'], source: 'listing' });
  put('2024-01-07/b.md', 'Beta'); // legacy flat layout
  put('2024/02/01/c.md', 'Gamma', { feed: 'ft', sections: [], source: 'sweep' });
  mkdirSync(join(dir, 'index')); writeFileSync(join(dir, 'index', '2019-01.md'), 'stale'); // old month pages
  mkdirSync(join(dir, '2019', '03', '02'), { recursive: true }); writeFileSync(join(dir, '2019', '03', '02', 'README.md'), 'stale');
  assert.equal(rebuildIndex(dir), 3);
  assert.ok(existsSync(join(dir, '2024', '01', '07', 'b.md')) && !existsSync(join(dir, '2024-01-07')), 'legacy moved');
  assert.ok(!existsSync(join(dir, 'index')) && !existsSync(join(dir, '2019')), 'stale generated files removed');
  const man = readFileSync(join(dir, '2024', '01', 'manifest.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(man.map((e) => [e.id, e.date, e.sections, e.source, e.words]), [['a', '2024-01-05', ['markets', 'equities'], 'listing', 500], ['b', '2024-01-07', null, null, 500]]);
  assert.match(readFileSync(join(dir, '2024', '01', '05', 'README.md'), 'utf8'), /- \[Alpha x\]\(a\.md\) · \*markets\* \(equities\)/);
  const jan = readFileSync(join(dir, '2024', '01', 'README.md'), 'utf8');
  assert.match(jan, /^2 articles/m);
  assert.ok(jan.indexOf('[2024-01-07]') < jan.indexOf('[2024-01-05]'), 'days newest first');
  assert.match(readFileSync(join(dir, '2024', 'README.md'), 'utf8'), /\| \[January\]\(01\/\) \| 2 \|/);
  assert.match(readFileSync(join(dir, 'README.md'), 'utf8'), /3 articles/);
  assert.deepEqual([...walkArticles(dir)].map((x) => x.rel), ['2024/01/05/a.md', '2024/01/07/b.md', '2024/02/01/c.md']);
  // cache: an unchanged file is not re-read (poison its manifest title: it must survive), a changed one is
  const mf = join(dir, '2024', '01', 'manifest.jsonl');
  writeFileSync(mf, readFileSync(mf, 'utf8').replace('"title":"Beta"', '"title":"Cached"'));
  rebuildIndex(dir);
  assert.match(readFileSync(mf, 'utf8'), /"title":"Cached"/);
  put('2024/01/07/b.md', 'Beta, edited headline');
  rebuildIndex(dir);
  assert.match(readFileSync(mf, 'utf8'), /"title":"Beta, edited headline"/);
});

test('buildSlice: skips FT house-ad teasers, keeps real posts about sales', () => {
  for (const t of ['Black Friday Sale Now On', 'Find festive gifts for finance nerds at the FT Alphaville swag store', 'Visit the FTAV swag shop']) assert.ok(PROMO_TITLE_RE.test(t), t);
  for (const t of ['For sale: Saba repellent', 'A closer look at the record-smashing ‘Hyperion’ corporate bond sale', 'FT Alphaville is finally getting a Substack']) assert.ok(!PROMO_TITLE_RE.test(t), t);
  const entries = [
    { section: 'alphaville', item: { url: 'https://www.ft.com/content/00000000-0000-0000-0000-000000000001', title: 'Black Friday Sale Now On', datetime: '2026-11-24T16:05:29Z' } },
    { section: 'alphaville', item: { url: 'https://www.ft.com/content/00000000-0000-0000-0000-000000000002', title: 'For sale: Saba repellent', datetime: '2026-07-29T18:44:51Z' } },
  ];
  assert.deepEqual(buildSlice(entries, { since: '2021-12-01', shard: 0, of: 1 }).map((x) => x.title), ['For sale: Saba repellent']);
});

test('leanAllows: FT + Cloudflare hosts only, never images/fonts/media', () => {
  assert.ok(leanAllows('https://www.ft.com/content/abc', 'Document'));
  assert.ok(leanAllows('https://www.ft.com/__origami/service/build/v3/bundles/js', 'Script'));
  assert.ok(leanAllows('https://challenges.cloudflare.com/turnstile/v0/api.js', 'Script'));
  assert.ok(leanAllows('https://www.ft.com/cdn-cgi/challenge-platform/h/b/fo/x', 'XHR'));
  assert.ok(!leanAllows('https://images.ft.com/v3/image/raw/x.jpg', 'Image'));
  assert.ok(!leanAllows('https://www.ft.com/__assets/font.woff2', 'Font'));
  assert.ok(!leanAllows('https://securepubads.g.doubleclick.net/tag/js/gpt.js', 'Script'));
  assert.ok(!leanAllows('https://www.googletagmanager.com/gtm.js', 'Script'));
  assert.ok(!leanAllows('https://notft.com.evil.example/x.js', 'Script'));
  assert.ok(leanAllows('data:image/svg+xml;base64,AAAA', 'Stylesheet'));
});

test('resolveSections: explicit list, or all = sections.txt (comments/blank lines ignored)', async () => {
  const { resolveSections } = await import('../ft_lib.mjs');
  assert.deepEqual(resolveSections('lex, technology'), ['lex', 'technology']);
  const all = resolveSections('all');
  assert.deepEqual(resolveSections(undefined), all);
  for (const s of ['alphaville', 'unhedged', 'markets', 'equities', 'lex', 'ft-view', 'martin-wolf', 'gillian-tett', 'technology']) assert.ok(all.includes(s), s);
  assert.ok(all.every((s) => /^[a-z0-9-]+$/.test(s)));
});

test('sweep TSV: last line wins in a file; terminal beats retryable across files', async () => {
  const { parseSweepTsv, sweepLine } = await import('../scripts/backfill_lib.mjs');
  const A = '00000000-0000-0000-0000-00000000000a', B = '00000000-0000-0000-0000-00000000000b';
  const f1 = [sweepLine({ slug: A, status: 'failed', attempts: 1, at: '2026-12-16T01:00' }),
    sweepLine({ slug: A, status: 'ok', attempts: 1, at: '2026-12-16T02:00', published: '2023-04-05T10:00:00Z', sections: ['markets', 'equities'] }),
    'garbage line', ''].join('\n');
  const f2 = sweepLine({ slug: A, status: 'failed', attempts: 2, at: '2026-12-16T03:00' }) + '\n' + sweepLine({ slug: B, status: 'offsection', at: '2026-12-16T01:00' });
  const m = parseSweepTsv([f1, f2]);
  assert.equal(m.get(A).status, 'ok'); // terminal in f1 beats later retryable in f2
  assert.deepEqual(m.get(A).sections, ['markets', 'equities']);
  assert.equal(m.get(A).published, '2023-04-05');
  assert.equal(m.get(B).status, 'offsection');
  assert.equal(m.size, 2);
});

test('buildSweepSlice: excludes, shards, oldest lastmod first', async () => {
  const { buildSweepSlice, fnv1a: h } = await import('../scripts/backfill_lib.mjs');
  const rows = Array.from({ length: 40 }, (_, i) => ({ slug: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`, lastmod: `2024-0${(i % 9) + 1}-01` }));
  const exclude = new Set([rows[0].slug]);
  const parts = [0, 1, 2].map((shard) => buildSweepSlice(rows, { shard, of: 3, exclude }));
  assert.equal(parts.flat().length, 39);
  for (const [shard, p] of parts.entries()) for (const r of p) assert.equal(h(r.slug) % 3, shard);
  for (const p of parts) for (let i = 1; i < p.length; i++) assert.ok(p[i - 1].lastmod <= p[i].lastmod);
});

test('sweepSections: sections.txt order, live blogs never members', async () => {
  const { sweepSections } = await import('../scripts/backfill_lib.mjs');
  const table = [{ name: 'alphaville', concept: 'a' }, { name: 'markets', concept: 'm' }, { name: 'lex', concept: 'l' }];
  assert.deepEqual(sweepSections(['m', 'x', 'a'], table), ['alphaville', 'markets']);
  assert.deepEqual(sweepSections(['m'], table, { live: true }), []);
  assert.deepEqual(sweepSections([], table), []);
});

test('merge_shard_state: folds a stale shard state into newer committed state, appends new sweep lines', async () => {
  const { execFileSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'ft-merge-'));
  mkdirSync(join(dir, 'state')); mkdirSync(join(dir, 'art', 'shard-0'), { recursive: true });
  // committed (newer): x ok at 02:39, y ok
  writeFileSync(join(dir, 'state', 'backfill-shard-0.json'), JSON.stringify({ x: { status: 'ok', at: '2026-12-16T02:39' }, y: { status: 'ok', at: '2026-12-16T02:30' } }));
  // stale shard: x still failed from 02:14, plus a fresh result z
  writeFileSync(join(dir, 'art', 'shard-0', 'state.json'), JSON.stringify({ x: { status: 'failed', at: '2026-12-16T02:14' }, z: { status: 'ok', at: '2026-12-16T02:45' } }));
  writeFileSync(join(dir, 'state', 'sweep-shard-0.tsv'), 'a\tok\n');
  writeFileSync(join(dir, 'art', 'shard-0', 'sweep.tsv'), 'a\tok\nb\tnobody\n');
  execFileSync('node', [join(HERE, 'scripts', 'merge_shard_state.mjs'), join(dir, 'art', 'shard-0')], { cwd: dir });
  const st = JSON.parse(readFileSync(join(dir, 'state', 'backfill-shard-0.json'), 'utf8'));
  assert.deepEqual(Object.fromEntries(Object.entries(st).map(([k, v]) => [k, v.status])), { x: 'ok', y: 'ok', z: 'ok' });
  assert.equal(readFileSync(join(dir, 'state', 'sweep-shard-0.tsv'), 'utf8'), 'a\tok\nb\tnobody\n');
});
