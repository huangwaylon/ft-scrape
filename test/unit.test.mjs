// Unit tests for the pure parts of lib/ and the site profile. Run: node --test test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { leanAllows } from '../lib/browser.mjs';
import { articleToMarkdown, corpusIds, pubDateDir, rebuildIndex, walkArticles } from '../lib/corpus.mjs';
import { articleStatus, extractJs } from '../lib/page.mjs';
import { resolveSections, sectionTable, site, slugOf } from '../lib/site.mjs';
import { buildSlice, buildSweepSlice, fnv1a, parseState, stateLine, sweepSections } from '../lib/state.mjs';
import { HERE, MAX_LIVES, nextAttempt, readJsonl } from '../lib/util.mjs';

const U = (n) => `https://www.ft.com/content/0000000${n}-0000-4000-8000-000000000000`;
const tmp = () => mkdtempSync(join(tmpdir(), 'scrape-'));

test('site profile: ids from article urls, sections, page scripts compile', () => {
  assert.equal(slugOf(U(1) + '?ref=x'), '00000001-0000-4000-8000-000000000000');
  assert.equal(slugOf('https://www.ft.com/markets'), null);
  assert.equal(site.articleUrl(slugOf(U(2))), U(2));
  assert.deepEqual(resolveSections('lex, technology'), ['lex', 'technology']);
  assert.equal(resolveSections('all').length, site.sections.length);
  assert.ok(sectionTable().every((r) => /^[a-z0-9-]+$/.test(r.name) && r.id));
  assert.doesNotThrow(() => new Function(`return ${extractJs(site)}`)); // parses (runs only in a page)
});

test('articleStatus: only a full, unbarriered, untruncated article is ok', () => {
  const art = (o) => ({ article: { paragraphCount: 5, barrier: null, truncated: false, ...o } });
  assert.equal(articleStatus(art({})), 'ok');
  assert.equal(articleStatus(art({ truncated: true })), 'failed');
  assert.equal(articleStatus(art({ paragraphCount: 0 })), 'failed');
  assert.equal(articleStatus(art({ barrier: 'register' })), 'barrier');
  assert.equal(articleStatus(art({ barrier: 'challenge-stuck' })), 'failed');
  assert.equal(articleStatus({ error: 'empty-shell' }), 'failed');
});

test('nextAttempt: retryable outcomes cost a life, gaveup at MAX_LIVES, terminal keeps the count', () => {
  assert.deepEqual(nextAttempt('failed', 0), { status: 'failed', attempts: 1 });
  assert.deepEqual(nextAttempt('barrier', MAX_LIVES - 1), { status: 'gaveup', attempts: MAX_LIVES });
  assert.deepEqual(nextAttempt('ok', 3), { status: 'ok', attempts: 3 });
  assert.deepEqual(nextAttempt('nobody'), { status: 'nobody', attempts: 0 });
});

test('leanAllows: profile hosts only, never images/fonts/media', () => {
  const ok = (u, t = 'Script') => leanAllows(u, t, site.leanHosts);
  assert.ok(ok('https://www.ft.com/content/abc', 'Document'));
  assert.ok(ok('https://challenges.cloudflare.com/turnstile/v0/api.js'));
  assert.ok(!ok('https://images.ft.com/x.jpg', 'Image'));
  assert.ok(!ok('https://www.ft.com/font.woff2', 'Font'));
  assert.ok(!ok('https://securepubads.g.doubleclick.net/gpt.js'));
  assert.ok(!ok('https://notft.com.evil.example/x.js'));
  assert.ok(ok('data:image/svg+xml;base64,AAAA', 'Stylesheet'));
});

test('readJsonl skips blank and corrupt lines; missing file is empty', () => {
  const f = join(tmp(), 'x.jsonl');
  writeFileSync(f, '{"a":1}\n\nnot json\n{"a":2}');
  assert.deepEqual(readJsonl(f), [{ a: 1 }, { a: 2 }]);
  assert.deepEqual(readJsonl(f + '.missing'), []);
});

test('fnv1a matches reference FNV-1a 32-bit values', () => {
  assert.equal(fnv1a(''), 0x811c9dc5);
  assert.equal(fnv1a('a'), 0xe40c292c);
  assert.equal(fnv1a('foobar'), 0xbf9cf968);
});

test('buildSlice: dedupes across sections, filters date + promos, shards exactly once, newest first', () => {
  const entries = [
    { section: 'markets', item: { url: U(1), title: 'one', datetime: '2024-01-02' } },
    { section: 'equities', item: { url: U(1) + '?ref=x', title: 'one', datetime: '2024-01-02' } },
    { section: 'markets', item: { url: U(2), title: 'two', datetime: '2024-03-01' } },
    { section: 'markets', item: { url: U(3), title: 'old', datetime: '2020-01-01' } },
    { section: 'markets', item: { url: U(4), title: 'undated' } },
    { section: 'alphaville', item: { url: U(5), title: 'Black Friday Sale Now On', datetime: '2024-11-24' } },
    { section: 'alphaville', item: { url: U(6), title: 'For sale: Saba repellent', datetime: '2024-07-29' } },
  ];
  const opts = { since: '2021-12-01', slugOf, promoRe: site.promoTitleRe };
  const all = buildSlice(entries, { ...opts, shard: 0, of: 1 });
  assert.deepEqual(all.map((x) => [x.slug.slice(0, 8), x.section]), [['00000006', 'alphaville'], ['00000002', 'markets'], ['00000001', 'markets']]);
  assert.ok(all.every((x) => !x.url.includes('?')));
  const parts = [0, 1, 2].map((shard) => buildSlice(entries, { ...opts, shard, of: 3 }).map((x) => x.slug));
  assert.deepEqual(parts.flat().sort(), all.map((x) => x.slug).sort());
});

test('buildSweepSlice: excludes, shards, oldest lastmod first', () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ slug: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`, lastmod: `2024-0${(i % 9) + 1}-01` }));
  const parts = [0, 1, 2].map((shard) => buildSweepSlice(rows, { shard, of: 3, exclude: new Set([rows[0].slug]) }));
  assert.equal(parts.flat().length, 39);
  for (const [shard, p] of parts.entries()) for (const r of p) assert.equal(fnv1a(r.slug) % 3, shard);
  for (const p of parts) for (let i = 1; i < p.length; i++) assert.ok(p[i - 1].lastmod <= p[i].lastmod);
});

test('sweepSections: profile order, live blogs never members', () => {
  const table = [{ name: 'alphaville', id: 'a' }, { name: 'markets', id: 'm' }, { name: 'lex', id: 'l' }];
  assert.deepEqual(sweepSections(['m', 'x', 'a'], table), ['alphaville', 'markets']);
  assert.deepEqual(sweepSections(['m'], table, { live: true }), []);
});

test('state TSV: last line wins in a file; terminal beats retryable across files', () => {
  const A = 'aaaa', B = 'bbbb';
  const f1 = [stateLine({ slug: A, status: 'failed', attempts: 1, at: '2026-12-16T01:00' }),
    stateLine({ slug: A, status: 'ok', attempts: 1, at: '2026-12-16T02:00', published: '2023-04-05T10:00:00Z', sections: ['markets', 'equities'] }),
    'garbage', ''].join('\n');
  const f2 = stateLine({ slug: A, status: 'failed', attempts: 2, at: '2026-12-16T03:00' }) + '\n' + stateLine({ slug: B, status: 'nobody', at: '2026-12-16T01:00' });
  const m = parseState([f1, f2]);
  assert.equal(m.get(A).status, 'ok');
  assert.deepEqual(m.get(A).sections, ['markets', 'equities']);
  assert.equal(m.get(A).published, '2023-04-05');
  assert.equal(m.get(B).status, 'nobody');
  assert.equal(m.size, 2);
});

test('merge_shard_state appends only new lines to state/shard-<k>.tsv', () => {
  const dir = tmp();
  mkdirSync(join(dir, 'art', 'shard-0'), { recursive: true });
  mkdirSync(join(dir, 'sites', 'ft'), { recursive: true });
  mkdirSync(join(dir, 'state'));
  writeFileSync(join(dir, 'state', 'shard-0.tsv'), 'a\tok\t0\tt1\t\t\n');
  writeFileSync(join(dir, 'art', 'shard-0', 'state.tsv'), 'a\tok\t0\tt1\t\t\nb\tnobody\t0\tt2\t\t\n');
  // run against a copy of the repo's lib + profile so dataDir() points at the temp dir
  execFileSync('cp', ['-R', join(HERE, 'lib'), join(HERE, 'scripts'), dir]);
  writeFileSync(join(dir, 'sites', 'ft', 'site.mjs'), readFileSync(join(HERE, 'sites', 'ft', 'site.mjs')));
  execFileSync('node', [join(dir, 'scripts', 'merge_shard_state.mjs'), join(dir, 'art', 'shard-0')], { cwd: dir });
  assert.equal(readFileSync(join(dir, 'state', 'shard-0.tsv'), 'utf8'), 'a\tok\t0\tt1\t\t\nb\tnobody\t0\tt2\t\t\n');
});

test('pubDateDir: YYYY/MM/DD of the UTC date, falls back to meta/now', () => {
  assert.equal(pubDateDir({ published: '2024-03-06T00:30:00+01:00' }), '2024/03/05');
  assert.equal(pubDateDir({}, { pubDate: 'Tue, 15 Dec 2026 10:00:00 GMT' }), '2026/12/15');
  assert.equal(pubDateDir({}, {}, new Date('2025-01-02T03:00:00Z')), '2025/01/02');
});

test('articleToMarkdown: safe frontmatter, host link, media, body, optional filter fields', () => {
  const md = articleToMarkdown({
    title: 'He said "hi"', url: U(1), published: '2024-01-01T00:00:00Z', barrier: null,
    jsonld: { wordCount: 900 }, paragraphCount: 2, body: 'First.\n\nSecond.',
    media: [{ src: 'https://images.ft.com/x.jpg', alt: 'chart', caption: 'Source: FT' }], fetchedAt: '2024-01-01T01:00:00Z',
  }, { feed: 'markets', sections: ['markets'], tags: ['t1'], source: 'listing' });
  assert.match(md, /^title: "He said \\"hi\\""$/m);
  assert.match(md, /^barrier: null$/m);
  assert.match(md, /^feed: "markets"$/m);
  assert.match(md, /^sections: \["markets"\]$/m);
  assert.match(md, /^tags: \["t1"\]$/m);
  assert.match(md, /^source: "listing"$/m);
  assert.match(md, /^# He said "hi"$/m);
  assert.match(md, /\*\[ft\.com\]\(https:\/\/www\.ft\.com\/content\//);
  assert.match(md, /!\[chart\]\(https:\/\/images\.ft\.com\/x\.jpg\)\n\*Source: FT\*/);
  assert.match(md, /First\.\n\nSecond\.\n/);
  assert.doesNotMatch(articleToMarkdown({ title: 'x' }, {}), /^(sections|tags|source):/m);
});

test('rebuildIndex: READMEs at every level, manifests (also the cache), stale pages pruned', () => {
  const dir = tmp();
  const put = (rel, title, meta = { feed: 'markets' }) => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), articleToMarkdown({ title, published: '2024-01-05T09:00:00Z', jsonld: { wordCount: 500 }, paragraphCount: 3 }, meta)); };
  put('2024/01/05/a.md', 'Alpha [x]', { feed: 'markets', sections: ['markets', 'equities'], source: 'listing' });
  put('2024/01/07/b.md', 'Beta');
  put('2024/02/01/c.md', 'Gamma', { feed: 'ft', sections: [], source: 'sweep' });
  mkdirSync(join(dir, '2019', '03', '02'), { recursive: true }); writeFileSync(join(dir, '2019', '03', '02', 'README.md'), 'stale');
  assert.equal(rebuildIndex(dir, { title: 'Test corpus' }), 3);
  assert.ok(!existsSync(join(dir, '2019')), 'stale generated pages removed');
  const mf = join(dir, '2024', '01', 'manifest.jsonl');
  const man = readFileSync(mf, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(man.map((e) => [e.id, e.date, e.sections, e.source, e.words]), [['a', '2024-01-05', ['markets', 'equities'], 'listing', 500], ['b', '2024-01-07', null, null, 500]]);
  assert.match(readFileSync(join(dir, '2024', '01', '05', 'README.md'), 'utf8'), /- \[Alpha x\]\(a\.md\) · \*markets\* \(equities\)/);
  const jan = readFileSync(join(dir, '2024', '01', 'README.md'), 'utf8');
  assert.match(jan, /^2 articles/m);
  assert.ok(jan.indexOf('[2024-01-07]') < jan.indexOf('[2024-01-05]'), 'days newest first');
  assert.match(readFileSync(join(dir, '2024', 'README.md'), 'utf8'), /\| \[January\]\(01\/\) \| 2 \|/);
  assert.match(readFileSync(join(dir, 'README.md'), 'utf8'), /^# Test corpus\n\n3 articles/);
  assert.deepEqual([...walkArticles(dir)].map((x) => x.rel), ['2024/01/05/a.md', '2024/01/07/b.md', '2024/02/01/c.md']);
  assert.deepEqual([...corpusIds(dir)].sort(), ['a', 'b', 'c']);
  // cache: an unchanged file is not re-read (its poisoned manifest title survives), a changed one is
  writeFileSync(mf, readFileSync(mf, 'utf8').replace('"title":"Beta"', '"title":"Cached"'));
  rebuildIndex(dir);
  assert.match(readFileSync(mf, 'utf8'), /"title":"Cached"/);
  put('2024/01/07/b.md', 'Beta, edited headline');
  rebuildIndex(dir);
  assert.match(readFileSync(mf, 'utf8'), /"title":"Beta, edited headline"/);
  assert.deepEqual(readdirSync(join(dir, '2024')).sort(), ['01', '02', 'README.md']);
});

test('parseState is order-independent (a conflict union may sort lines)', async () => {
  const { parseState: ps } = await import('../lib/state.mjs');
  const lines = ['s\tfailed\t1\t2026-12-16T01:00\t\t', 's\tbarrier\t2\t2026-12-16T02:00\t\t', 's\tfailed\t3\t2026-12-16T03:00\t\t'];
  for (const order of [lines, [...lines].reverse(), [...lines].sort()]) assert.deepEqual(ps([order.join('\n')]).get('s').attempts, 3);
  assert.equal(ps([[...lines, 't\tok\t0\t2026-12-16T00:00\t\t', 't\tfailed\t4\t2026-12-16T05:00\t\t'].join('\n')]).get('t').status, 'ok');
});

test('merge_shard_state edge cases: no trailing newline, missing target, missing state.tsv, rerun', () => {
  const dir = tmp();
  execFileSync('cp', ['-R', join(HERE, 'lib'), join(HERE, 'scripts'), join(HERE, 'sites'), dir]);
  mkdirSync(join(dir, 'state')); mkdirSync(join(dir, 'art', 'shard-1'), { recursive: true }); mkdirSync(join(dir, 'art', 'shard-2'), { recursive: true });
  const run = (k) => execFileSync('node', [join(dir, 'scripts', 'merge_shard_state.mjs'), join(dir, 'art', `shard-${k}`)], { cwd: dir });
  writeFileSync(join(dir, 'state', 'shard-1.tsv'), 'a\tok\t0\tt1\t\t'); // no trailing newline
  writeFileSync(join(dir, 'art', 'shard-1', 'state.tsv'), 'b\tok\t0\tt2\t\t\n');
  run(1); run(1);
  assert.equal(readFileSync(join(dir, 'state', 'shard-1.tsv'), 'utf8'), 'a\tok\t0\tt1\t\t\nb\tok\t0\tt2\t\t\n');
  run(2); // no state.tsv in the artifact: nothing created
  assert.ok(!existsSync(join(dir, 'state', 'shard-2.tsv')));
  writeFileSync(join(dir, 'art', 'shard-2', 'state.tsv'), 'c\tnobody\t0\tt3\t\t\n');
  run(2);
  assert.equal(readFileSync(join(dir, 'state', 'shard-2.tsv'), 'utf8'), 'c\tnobody\t0\tt3\t\t\n');
});

test('makeBreaker: trips at 15/16 (not at normal bursty failure), pauses 3/6/12 min, stops after 3 trips', async () => {
  const { makeBreaker } = await import('../lib/state.mjs');
  let t = 0;
  const b = makeBreaker({ now: () => t });
  for (let i = 0; i < 2; i++) b.record(false);
  for (let i = 0; i < 14; i++) assert.equal(b.record(true), null); // 14 of 16 failed: no trip
  assert.equal(b.record(true), 3);                                   // 15 of 16: pause 3 min
  for (let i = 0; i < 3; i++) assert.equal(b.record(true), null);    // in-flight failures during the pause don't trip
  t += 3 * 60_000 + 1;
  let next = null, n = 0;
  while (next === null && n < 16) { next = b.record(true); n++; }   // still failing after the pause: escalate
  assert.equal(next, 6);
  t += 6 * 60_000 + 1;
  for (let i = 0; i < 4; i++) b.record(false);                       // recovery resets trips
  assert.equal(b.trips, 0);
  for (let trip = 1; trip <= 3; trip++) { for (let i = 0; i < 16; i++) b.record(true); t += 60 * 60_000; }
  for (let i = 0; i < 16; i++) b.record(true);
  assert.match(b.stop, /circuit breaker/);
});

test('pollTodo: skips corpus ids, fetched-ok and exhausted items; retries failed; honours max', async () => {
  const { pollTodo } = await import('../lib/state.mjs');
  const items = ['a', 'b', 'c', 'd', 'e', 'f'].map((slug) => ({ slug }));
  const seen = { b: { ok: true, attempts: 0 }, c: { ok: false, attempts: MAX_LIVES }, d: { ok: false, attempts: 2 } };
  assert.deepEqual(pollTodo(items, seen, new Set(['a'])).map((x) => x.slug), ['d', 'e', 'f']);
  assert.deepEqual(pollTodo(items, seen, new Set(['a']), 2).map((x) => x.slug), ['d', 'e']);
});

// A fake CDP connection: a page that is challenged on the first navigation in a jar and
// serves the article on the next — the CI behaviour fetchArticleWithRetry is built around.
function fakeConn({ article, challengeFirst = true }) {
  const navs = new Map(); // context -> navigations
  const sessions = new Map(); // session -> context
  let n = 0;
  const cdp = {
    closed: false,
    on: () => () => {},
    async send(method, params = {}, s) {
      switch (method) {
        case 'Target.createBrowserContext': return { browserContextId: `ctx${++n}` };
        case 'Target.createTarget': { const t = `t${++n}`; sessions.set(`s-${t}`, params.browserContextId); return { targetId: t }; }
        case 'Target.attachToTarget': return { sessionId: `s-${params.targetId}` };
        case 'Page.navigate': { const c = sessions.get(s); navs.set(c, (navs.get(c) ?? 0) + 1); return {}; }
        case 'Runtime.evaluate': {
          const challenged = challengeFirst && navs.get(sessions.get(s)) === 1;
          if (params.expression.startsWith('document.title +')) return { result: { value: challenged ? 'Just a moment...\u0000complete' : 'Article\u0000complete' } };
          if (params.expression.startsWith('(function extractInPage')) return { result: { value: challenged ? { ...article, paragraphCount: 0, barrier: 'challenge-stuck' } : article } };
          return { result: { value: null } };
        }
        default: return {};
      }
    },
  };
  return { cdp, reconnect: async () => cdp, close() {} };
}

test('fetchArticleWithRetry: challenged first load, same-jar retry returns the article', async () => {
  const { fetchArticleWithRetry } = await import('../lib/page.mjs');
  const article = { title: 'T', paragraphCount: 3, barrier: null, truncated: false, body: 'a\n\nb\n\nc', media: [], lazyImages: 0, tags: [] };
  const res = await fetchArticleWithRetry(fakeConn({ article }), U(1), { site, label: 't' });
  assert.equal(articleStatus(res), 'ok');
  assert.equal(res.article.title, 'T');
  const stuck = await fetchArticleWithRetry(fakeConn({ article: { ...article, paragraphCount: 0 }, challengeFirst: false }), U(2), { site, label: 't', shellGraceMs: 0 });
  assert.equal(stuck.error, 'empty-shell');
});
