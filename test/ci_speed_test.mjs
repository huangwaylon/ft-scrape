#!/usr/bin/env node
// ci_speed_test.mjs — where do the ~46s of a Cloudflare challenge go on CI, and
// does per-runner concurrency (separate cookie jars) multiply throughput?
// Logs request URLs (path only, no query), timings and counts — never article text.
//
//   node test/ci_speed_test.mjs trace [N]            network trace of N articles' challenged attempt
//   node test/ci_speed_test.mjs parallel <K> [N]     N articles, K concurrent workers (contextMode article)
//   node test/ci_speed_test.mjs block <pattern,...> [N]  like trace but Network.setBlockedURLs(patterns)
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { articleStatus, CDP, ensureBrave, fetchArticle, fetchArticleWithRetry, HERE, newContext, disposeContext, sleep } from '../ft_lib.mjs';
import { loadStream } from '../stream_probe.mjs';

const [what, a1, a2] = process.argv.slice(2);
const headerMode = process.env.HEADER_MODE ?? 'extra';
const challengeBailMs = process.env.CHALLENGE_BAIL_MS ? Number(process.env.CHALLENGE_BAIL_MS) : null;
const lean = process.env.LEAN === '1';
console.log(`lean=${lean} bail=${challengeBailMs} headerMode=${headerMode} extension=${process.env.FT_NO_EXTENSION === '1' ? 'off' : 'on'}`);
const cdp = new CDP(await ensureBrave({ port: 9222 }));
await cdp.open();

// failed slugs from committed state: an offset per mode so jobs don't share articles
function slugs(n, offset) {
  return readdirSync(join(HERE, 'state')).filter((f) => /^backfill-shard-\d+\.json$/.test(f))
    .flatMap((f) => Object.entries(JSON.parse(readFileSync(join(HERE, 'state', f), 'utf8'))))
    .filter(([, v]) => v.status === 'failed').map(([s]) => s).sort().slice(offset, offset + n);
}
const short = (u) => { try { const x = new URL(u); return (x.host + x.pathname).slice(0, 90); } catch { return String(u).slice(0, 90); } };

async function traced(slug, blocked) {
  const reqs = new Map(); const navs = []; let t0 = null;
  const off = cdp.on((m) => {
    const p = m.params ?? {};
    const now = p.timestamp ?? p.wallTime;
    if (m.method === 'Network.requestWillBeSent') {
      t0 ??= p.timestamp;
      reqs.set(p.requestId + ':' + (p.redirectResponse ? reqs.size : ''), { url: p.request.url, type: p.type, start: p.timestamp, end: null, status: null, err: null, id: p.requestId });
    } else if (m.method === 'Network.responseReceived') {
      for (const r of reqs.values()) if (r.id === p.requestId && r.status === null) r.status = p.response.status;
    } else if (m.method === 'Network.loadingFinished' || m.method === 'Network.loadingFailed') {
      for (const r of reqs.values()) if (r.id === p.requestId && r.end === null) { r.end = now; r.err = p.errorText ?? null; }
    } else if (m.method === 'Page.frameNavigated' && !p.frame.parentId) {
      navs.push(p.frame.url);
    } else if (m.method === 'Page.lifecycleEvent' && t0) {
      // ignore
    }
  });
  const ctx = await newContext(cdp);
  try {
    // attempt 1 (the challenged one), traced; blocking happens via a pre-created tab hook below
    const res = await fetchArticle(cdp, `https://www.ft.com/content/${slug}`, { spoofHeaders: true, browserContextId: ctx, blockedUrls: blocked, headerMode });
    const tEnd = Math.max(...[...reqs.values()].map((r) => r.end ?? r.start));
    console.log(`TRACE ${slug} total=${(res.timing.totalMs / 1000).toFixed(1)}s ready=${res.timing.readyMs} challenge=${res.challengeSeen} paras=${res.article?.paragraphCount ?? 0} requests=${reqs.size} navs=${navs.map(short).join(' > ')}`);
    const rows = [...reqs.values()].map((r) => ({ ...r, s: r.start - t0, d: (r.end ?? tEnd) - r.start }));
    rows.sort((x, y) => x.s - y.s);
    for (const r of rows) {
      if (r.d > 2 || /challenge|cdn-cgi|turnstile|cloudflare/i.test(r.url) || r.type === 'Document' || r.err || r.end === null)
        console.log(`  +${r.s.toFixed(1)}s ${r.d.toFixed(1)}s ${r.type} ${r.status ?? '-'}${r.err ? ' ERR ' + r.err : ''}${r.end === null ? ' PENDING' : ''} ${short(r.url)}`);
    }
    // gaps: periods > 3s with no request starting
    const starts = rows.map((r) => r.s);
    for (let i = 1; i < starts.length; i++) if (starts[i] - starts[i - 1] > 3) console.log(`  GAP ${starts[i - 1].toFixed(1)}s -> ${starts[i].toFixed(1)}s (no new requests)`);
    // the retry, untraced, to confirm the jar passes
    const r2 = await fetchArticle(cdp, `https://www.ft.com/content/${slug}`, { spoofHeaders: true, browserContextId: ctx, headerMode });
    console.log(`  retry: ${(r2.timing.totalMs / 1000).toFixed(1)}s paras=${r2.article?.paragraphCount ?? 0} truncated=${r2.article?.truncated} barrier=${r2.article?.barrier} challenge=${r2.challengeSeen}`);
    console.log(`  attempt1: paras=${res.article?.paragraphCount ?? 0} truncated=${res.article?.truncated} barrier=${res.article?.barrier}`);
  } finally { off(); await disposeContext(cdp, ctx); }
}

if (what === 'trace' || what === 'block') {
  const blocked = what === 'block' ? a1.split(',') : undefined;
  const n = Number((what === 'block' ? a2 : a1) ?? 3);
  for (const s of slugs(n, what === 'block' ? 40 : 20)) { await traced(s, blocked); await sleep(1500); }
}

if (what === 'parallel') {
  const K = Number(a1), N = Number(a2 ?? 12);
  const queue = slugs(N, Number(process.env.SLUG_OFFSET ?? 60 + K * 20));
  const t0 = Date.now(); const results = [];
  await Promise.all(Array.from({ length: K }, async (_, w) => {
    await sleep(w * 3000); // stagger starts
    while (queue.length) {
      const slug = queue.shift(); const t = Date.now();
      const res = await fetchArticleWithRetry(cdp, `https://www.ft.com/content/${slug}`, 3, { spoofHeaders: true, contextMode: 'article', headerMode, challengeBailMs, lean });
      const st = articleStatus(res);
      results.push(st);
      if (st === 'ok' && res.article?.truncated) console.log('  TRUNCATED?');
      console.log(`[w${w}] ${st} attempt=${res.attempt ?? '-'} ${((Date.now() - t) / 1000).toFixed(1)}s paras=${res.article?.paragraphCount ?? 0} words~${(res.article?.body ?? '').split(/\s+/).length} decl=${res.article?.jsonld?.wordCount ?? '?'} media=${res.article?.media?.length ?? 0} trunc=${res.article?.truncated}`);
    }
  }));
  const wall = (Date.now() - t0) / 1000, ok = results.filter((x) => x === 'ok').length;
  console.log(`SUMMARY parallel K=${K} ok=${ok}/${results.length} wall=${Math.round(wall)}s effective=${(wall / Math.max(ok, 1)).toFixed(1)}s/ok-article`);
}
if (what === 'streams') {
  // stream pages: fresh jar per page, bail on challenge after 1s, retry in the same jar
  async function page(url, tag = '') {
    const ctx = await newContext(cdp); const t0 = Date.now();
    try {
      for (let attempt = 1; attempt <= 4; attempt++) {
        const v = await loadStream(cdp, url, { browserContextId: ctx, challengeBailMs: challengeBailMs ?? 1000, pollMs: 1000 });
        const dated = v.items.map((x) => x.datetime).filter(Boolean).sort();
        if (v.items.length || attempt === 4) {
          console.log(`PAGE${tag} ${url.replace('https://www.ft.com', '')} attempt=${attempt} ${((Date.now() - t0) / 1000).toFixed(1)}s loaded=${v.loaded} items=${v.items.length} ${dated[0] ?? '?'}..${dated.at(-1) ?? '?'} title="${v.title}" next=${v.next ? 'y' : 'n'}${v.items.length ? '' : ' body="' + (v.bodyStart ?? '').replace(/\s+/g, ' ').slice(0, 120) + '"'}`);
          return v;
        }
        await sleep(300);
      }
    } finally { await disposeContext(cdp, ctx); }
  }
  for (const p of [1, 2, 150, 199, 200, 201, 220]) await page(`https://www.ft.com/markets${p > 1 ? `?page=${p}` : ''}`);
  // 4 pages at once
  const t0 = Date.now();
  await Promise.all([3, 4, 5, 6].map((p, i) => sleep(i * 500).then(() => page(`https://www.ft.com/equities?page=${p}`, ' [par]'))));
  console.log(`PAR4 wall=${((Date.now() - t0) / 1000).toFixed(1)}s`);
  // concept ids + search
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  async function evalPage(url, expr) {
    const ctx = await newContext(cdp);
    try {
      for (let attempt = 1; attempt <= 4; attempt++) {
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId: ctx });
        const { sessionId: s } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        await cdp.send('Page.enable', {}, s); await cdp.send('Page.navigate', { url }, s);
        let out = null; const t0 = Date.now();
        while (Date.now() - t0 < 25000) {
          await sleep(1000);
          const t = (await cdp.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, s)).result.value;
          if (!t || /security verification|just a moment/i.test(t)) { if (t && Date.now() - t0 > 1000) break; continue; }
          out = (await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, s)).result.value;
          if (out?.ok) break;
        }
        await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
        if (out?.ok) return out;
        await sleep(300);
      }
    } finally { await disposeContext(cdp, ctx); }
    return null;
  }
  const CONCEPT_JS = `(() => { const h = document.documentElement.outerHTML; if (!/teaser/.test(h)) return null;
    const near = []; for (const m of h.matchAll(/.{0,60}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}).{0,30}/g)) { if (/concept|stream|myft|follow/i.test(m[0])) near.push(m[0].replace(/\\s+/g,' ')); }
    const dc = [...document.querySelectorAll('[data-concept-id]')].map((x) => x.dataset.conceptId);
    return { ok: true, dataConcept: [...new Set(dc)].slice(0, 4), near: [...new Set(near)].slice(0, 4) }; })()`;
  const concepts = {};
  for (const sec of ['markets', 'equities', 'alphaville', 'unhedged']) {
    const c = await evalPage(`https://www.ft.com/${sec}`, CONCEPT_JS);
    concepts[sec] = c?.dataConcept?.[0];
    console.log(`CONCEPT ${sec} ${JSON.stringify(c)}`);
  }
  const SEARCH_JS = `(() => { if (!document.querySelector('.search-results, .search-results__list, main')) return null;
    const items = [...document.querySelectorAll('.search-results__list-item, li.search-results__list-item')];
    const dates = items.map((li) => li.querySelector('time')?.getAttribute('datetime')).filter(Boolean).sort();
    const tags = items.map((li) => li.querySelector('.o-teaser__tag')?.innerText.trim()).filter(Boolean);
    return { ok: items.length > 0 || /no results/i.test(document.body.innerText), n: items.length, oldest: dates[0], newest: dates.at(-1),
      heading: (document.querySelector('.search-results__heading-title, .search-results__heading, h1')?.innerText ?? '').trim().slice(0, 100),
      pager: (document.querySelector('.search-pagination, [class*=pagination]')?.innerText ?? '').replace(/\\s+/g, ' ').trim().slice(0, 100),
      tags: [...new Set(tags)].slice(0, 6), body: items.length ? undefined : document.body.innerText.replace(/\\s+/g, ' ').slice(0, 200) }; })()`;
  const qs = [
    'search?q=markets&dateFrom=2022-01-01&dateTo=2022-01-31&sort=date',
    'search?q=markets&dateFrom=2022-01-01&dateTo=2022-01-31&sort=date&page=40',
    'search?q=markets&dateFrom=2022-01-01&dateTo=2022-01-31&sort=date&page=41',
  ];
  if (concepts.markets) qs.push(`search?concept=${concepts.markets}&dateFrom=2022-01-01&dateTo=2022-01-31&sort=date`, `search?q=&concept=${concepts.markets}&dateFrom=2022-01-01&dateTo=2022-01-07&sort=date&page=2`);
  if (concepts.equities) qs.push(`search?concept=${concepts.equities}&dateFrom=2021-12-01&dateTo=2021-12-31&sort=date`);
  for (const q of qs) console.log(`SEARCH /${q} ${JSON.stringify(await evalPage('https://www.ft.com/' + q, SEARCH_JS))}`);
}
if (what === 'search') {
  // anonymous search depth + concept-filter syntax. Logs counts/dates/url only.
  const M = 'c91b1fad-1097-468b-be82-9a8ff717d54c', E = 'b7ea3c33-ea8c-432e-bb7e-e3bbc8fdc2bb';
  const JS = `(() => { if (!document.title || /security verification|just a moment/i.test(document.title)) return null;
    const items = [...document.querySelectorAll('.search-results__list-item, li.search-results__list-item, .o-teaser')];
    const dates = items.map((li) => li.querySelector('time')?.getAttribute('datetime')).filter(Boolean).sort();
    return { url: location.href.replace('https://www.ft.com', ''), title: document.title.slice(0, 60), n: items.length, oldest: dates[0], newest: dates.at(-1),
      pager: (document.querySelector('.search-pagination, [class*=pagination], .search-results__heading-title')?.innerText ?? '').replace(/\\s+/g, ' ').trim().slice(0, 80),
      filters: [...document.querySelectorAll('a[href*="concept="]')].slice(0, 4).map((a) => a.getAttribute('href').slice(0, 140)),
      body: items.length ? undefined : document.body.innerText.replace(/\\s+/g, ' ').slice(0, 160) }; })()`;
  async function grab(path) {
    const ctx = await newContext(cdp);
    try {
      for (let attempt = 1; attempt <= 4; attempt++) {
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId: ctx });
        const { sessionId: s } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        await cdp.send('Page.enable', {}, s); await cdp.send('Page.navigate', { url: 'https://www.ft.com' + path }, s);
        let out = null; const t0 = Date.now();
        while (Date.now() - t0 < 15000) {
          await sleep(1000);
          out = (await cdp.send('Runtime.evaluate', { expression: JS, returnByValue: true }, s)).result.value;
          if (out?.n) break;
          if (!out && Date.now() - t0 >= 1000) break; // challenge/blank: bail, retry in this jar
        }
        await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
        if (out) return out;
        await sleep(300);
      }
    } finally { await disposeContext(cdp, ctx); }
    return null;
  }
  const D = '&dateFrom=2022-01-01&dateTo=2022-01-31&sort=date';
  for (const path of [
    `/search?q=markets${D}&page=2`, `/search?q=markets${D}&page=10`, `/search?q=markets${D}&page=20`, `/search?q=markets${D}&page=30`, `/search?q=markets${D}&page=39`,
    `/search?q=${D}`, `/search?q=*${D}`,
    `/search?q=&concept=${M}${D}`, `/search?concept=${M}&q=${D}&expandRefinements=true`, `/search?q=markets&concept=${M}${D}`,
    `/search?q=markets${D}&expandRefinements=true`,
    `/stream/${M}`, `/stream/${M}?page=201`, `/search?q=equities&concept=${E}&dateFrom=2021-12-01&dateTo=2021-12-31&sort=date`,
  ]) console.log(`SEARCH ${path} ${JSON.stringify(await grab(path))}`);
}
if (what === 'recall') {
  // Which search term, combined with a section's concept filter, finds ALL of the
  // section's articles? Compare search results against the (complete) listing index
  // for a window inside the listing's coverage. Logs counts only.
  const CONCEPT = { markets: 'c91b1fad-1097-468b-be82-9a8ff717d54c', equities: 'b7ea3c33-ea8c-432e-bb7e-e3bbc8fdc2bb', alphaville: '89d15f70-640d-11e4-9803-0800200c9a66', unhedged: 'db8de0a9-7c15-46c8-b0cc-3977c6bd5e8b' };
  const JS = `(() => { if (!document.title || /security verification|just a moment/i.test(document.title)) return null;
    const items = [...document.querySelectorAll('li.search-results__list-item')].map((li) => ({
      url: (li.querySelector('a.js-teaser-heading-link, .o-teaser__heading a')?.href ?? '').split('?')[0],
      dt: li.querySelector('time')?.getAttribute('datetime') ?? null }));
    return { n: items.length, items, pager: (document.querySelector('.search-results__heading-title, .search-pagination')?.innerText ?? '').replace(/\\s+/g, ' ').trim().slice(0, 60),
      walled: /subscribe for just/i.test(document.body.innerText.slice(0, 600)) && !items.length }; })()`;
  async function grab(path) {
    const ctx = await newContext(cdp);
    try {
      for (let attempt = 1; attempt <= 5; attempt++) {
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId: ctx });
        const { sessionId: s } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        await cdp.send('Page.enable', {}, s); await cdp.send('Page.navigate', { url: 'https://www.ft.com' + path }, s);
        let out = null; const t0 = Date.now();
        while (Date.now() - t0 < 15000) {
          await sleep(1000);
          out = (await cdp.send('Runtime.evaluate', { expression: JS, returnByValue: true }, s)).result.value;
          if (out?.n || out?.walled) break;
          if (!out && Date.now() - t0 >= 1000) break;
        }
        await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
        if (out && (out.n || out.walled || attempt >= 3)) return out;
        await sleep(300);
      }
    } finally { await disposeContext(cdp, ctx); }
    return null;
  }
  const cases = [
    { section: 'equities', from: '2022-03-07', to: '2022-03-13' },
    { section: 'markets', from: '2026-03-02', to: '2026-03-03' },
  ];
  const terms = (process.env.TERMS ?? 'SECTION,the,and,a,said,FT').split(',');
  for (const c of cases) {
    const ref = new Set(readFileSync(join(HERE, 'index', `${c.section}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      .filter((x) => x.datetime && x.datetime >= c.from && x.datetime < c.to + 'T23:59:59.999Z').map((x) => x.url.split('?')[0]));
    for (const t of terms) {
      const q = t === 'SECTION' ? c.section : t;
      const found = new Set(); let pages = 0, pager = '', walledAt = null, lastN = 0;
      for (let page = 1; page <= 25; page++) {
        const r = await grab(`/search?q=${encodeURIComponent(q)}&concept=${CONCEPT[c.section]}&dateFrom=${c.from}&dateTo=${c.to}&sort=date${page > 1 ? `&page=${page}` : ''}`);
        if (!r) { console.log(`  ${c.section} q=${q} p${page}: no load`); break; }
        if (page === 1) pager = r.pager;
        if (r.walled) { walledAt = page; break; }
        if (!r.n) break;
        pages = page; lastN = r.n;
        for (const it of r.items) found.add(it.url);
        if (r.n < 25) break;
      }
      const hit = [...ref].filter((u) => found.has(u)).length;
      console.log(`RECALL ${c.section} ${c.from}..${c.to} q="${q}" index=${ref.size} search=${found.size} overlap=${hit} recall=${ref.size ? (hit / ref.size * 100).toFixed(0) : '-'}% extra=${found.size - hit} pages=${pages} walledAt=${walledAt} pager="${pager}"`);
    }
  }
}
if (what === 'membership') {
  // Does an article page reveal which stream sections list it? Truth = our listing indexes.
  const SECS = readFileSync(join(HERE, 'sections.txt'), 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);
  const members = new Map(); // slug -> Set(sections whose listing has it)
  const bySec = {};
  for (const sec of SECS) {
    const items = readFileSync(join(HERE, 'index', `${sec}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    bySec[sec] = items;
    for (const it of items) { const sl = it.url.match(/[0-9a-f-]{36}/)?.[0]; if (sl) (members.get(sl) ?? members.set(sl, new Set()).get(sl)).add(sec); }
  }
  // section concept ids from stream page 1
  const conceptOf = {};
  for (const sec of SECS) {
    const ctx = await newContext(cdp);
    try {
      for (let a = 1; a <= 4 && !conceptOf[sec]; a++) {
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId: ctx });
        const { sessionId: s } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        await cdp.send('Page.enable', {}, s); await cdp.send('Page.navigate', { url: `https://www.ft.com/${sec}` }, s);
        const t0 = Date.now();
        while (Date.now() - t0 < 12000) {
          await sleep(1000);
          const v = (await cdp.send('Runtime.evaluate', { returnByValue: true, expression: `document.querySelector('#site-content')?.dataset.conceptId || document.querySelector('[data-concept-id]')?.dataset.conceptId || null` }, s)).result.value;
          if (v) { conceptOf[sec] = v; break; }
          if (Date.now() - t0 > 1500 && !(await cdp.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, s)).result.value) break;
        }
        await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
      }
    } finally { await disposeContext(cdp, ctx); }
  }
  console.log(`CONCEPTS ${JSON.stringify(conceptOf)}`);
  const ids = Object.values(conceptOf);
  const extraJs = `(() => { const h = document.documentElement.outerHTML; const ids = ${JSON.stringify(ids)};
    const ld = [...document.querySelectorAll('script[type="application/ld+json"]')].map((x) => x.textContent).join(' ');
    return { inHtml: ids.filter((i) => h.includes(i)), inLd: ids.filter((i) => ld.includes(i)),
      topper: (document.querySelector('.o-topper__tags, .o-topper__topic, [data-trackable="primary-tag"], .topper__primary-theme')?.innerText ?? '').trim().slice(0, 40),
      section: document.querySelector('meta[property="article:section"]')?.content ?? null }; })()`;
  // samples: 3 known members per section (spread over the listing), + 10 random sitemap articles not in any listing
  const samples = [];
  for (const sec of SECS) { const it = bySec[sec]; for (const k of [0.1, 0.5, 0.9]) samples.push(it[Math.floor(it.length * k)].url.match(/[0-9a-f-]{36}/)[0]); }
  const neg = (process.env.NEG ?? '').split(',').filter(Boolean);
  samples.push(...neg);
  const secOfId = Object.fromEntries(Object.entries(conceptOf).map(([k, v]) => [v, k]));
  let tp = 0, fp = 0, fn = 0, tpC = 0, fpC = 0, fnC = 0;
  for (const slug of samples) {
    const res = await fetchArticleWithRetry(cdp, `https://www.ft.com/content/${slug}`, 3, { spoofHeaders: true, contextMode: 'article', challengeBailMs: 1000, lean: true, extraJs });
    const truth = [...(members.get(slug) ?? [])].sort();
    const viaHtml = (res.extra?.inHtml ?? []).map((i) => secOfId[i]).sort();
    const viaConcepts = (res.article?.concepts ?? []).filter((i) => secOfId[i]).map((i) => secOfId[i]).sort();
    for (const s2 of SECS) {
      const t = truth.includes(s2), h = viaHtml.includes(s2), c = viaConcepts.includes(s2);
      if (t && h) tp++; else if (!t && h) fp++; else if (t && !h) fn++;
      if (t && c) tpC++; else if (!t && c) fpC++; else if (t && !c) fnC++;
    }
    console.log(`MEMBER ${slug.slice(0, 8)} ok=${articleStatus(res)} pub=${(res.article?.published ?? '').slice(0, 10)} truth=[${truth}] html=[${viaHtml}] concepts=[${viaConcepts}] nConcepts=${res.article?.concepts?.length ?? 0} topper="${res.extra?.topper ?? ''}" section=${res.extra?.section}`);
  }
  console.log(`SCORE html: tp=${tp} fp=${fp} fn=${fn} | data-concept-id: tp=${tpC} fp=${fpC} fn=${fnC}`);
}
cdp.close();
process.exit(0);
