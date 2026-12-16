#!/usr/bin/env node
// ci_strategy_test.mjs — CI diagnostic for the Cloudflare cookie-jar strategy
// (and stream/search discovery). Runs the real ft_lib code paths. Logs counts,
// timings and titles only, never article text (the repo is public).
//
//   node test/ci_strategy_test.mjs articles <shared|article|attempt> [N]
//       fetch N (default 8) recently failed backfill articles with that contextMode
//   node test/ci_strategy_test.mjs streams <shared|fresh>
//       load stream pages around the pagination cap + probe FT search
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { articleStatus, CDP, ensureBrave, fetchArticleWithRetry, HERE, newContext, disposeContext, sleep } from '../ft_lib.mjs';
import { loadStream } from '../stream_probe.mjs';

const [what, mode, nArg] = process.argv.slice(2);
const cdp = new CDP(await ensureBrave({ port: 9222 }));
await cdp.open();

if (what === 'articles') {
  const N = Number(nArg ?? 8);
  // the newest failed slugs across committed shard states: known-bad under the old code
  const failed = readdirSync(join(HERE, 'state')).filter((f) => /^backfill-shard-\d+\.json$/.test(f))
    .flatMap((f) => Object.entries(JSON.parse(readFileSync(join(HERE, 'state', f), 'utf8'))))
    .filter(([, v]) => v.status === 'failed')
    .sort((a, b) => (a[0] < b[0] ? -1 : 1)) // deterministic, same set for every mode
    .slice(0, N);
  const out = [];
  for (const [slug, v] of failed) {
    const t0 = Date.now();
    const res = await fetchArticleWithRetry(cdp, `https://www.ft.com/content/${slug}`, 3, { spoofHeaders: true, contextMode: mode });
    const status = articleStatus(res);
    out.push({ status, attempt: res.attempt ?? null, secs: Math.round((Date.now() - t0) / 1000), paras: res.article?.paragraphCount ?? 0 });
    console.log(`[${mode}] ${status} attempt=${res.attempt ?? '-'} ${Math.round((Date.now() - t0) / 1000)}s paras=${res.article?.paragraphCount ?? 0} "${(v.title ?? '').slice(0, 50)}"`);
    await sleep(1500);
  }
  const ok = out.filter((x) => x.status === 'ok');
  console.log(`SUMMARY articles mode=${mode} ok=${ok.length}/${out.length} avg_s=${Math.round(out.reduce((s, x) => s + x.secs, 0) / Math.max(out.length, 1))} avg_ok_s=${Math.round(ok.reduce((s, x) => s + x.secs, 0) / Math.max(ok.length, 1))}`);
}

if (what === 'streams') {
  // shared: default jar for every page; fresh: a context per page, reused across its retries
  async function page(url) {
    const ctx = mode === 'fresh' ? await newContext(cdp) : undefined;
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const t0 = Date.now();
        const v = await loadStream(cdp, url, { browserContextId: ctx });
        const dated = v.items.map((x) => x.datetime).filter(Boolean).sort();
        console.log(`[${mode}] ${url} attempt=${attempt} loaded=${v.loaded} challenge=${v.challengeSeen} items=${v.items.length} ${dated[0] ?? '?'}..${dated.at(-1) ?? '?'} ${Math.round((Date.now() - t0) / 1000)}s title="${v.title}"`);
        if (v.items.length) return v;
        await sleep(v.challengeSeen ? 500 : 3000);
      }
    } finally { await disposeContext(cdp, ctx); }
    return null;
  }
  for (const sec of ['markets', 'equities', 'alphaville']) {
    for (const p of [1, 2, 3, 100, 199, 200, 201, 250]) await page(`https://www.ft.com/${sec}${p > 1 ? `?page=${p}` : ''}`);
  }
  // concept ids (for search), from the stream page's markup
  for (const sec of ['markets', 'equities', 'alphaville', 'unhedged']) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: s } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, s);
    await cdp.send('Page.navigate', { url: `https://www.ft.com/${sec}` }, s);
    let info = null;
    for (let i = 0; i < 40 && !info; i++) {
      await sleep(2000);
      info = (await cdp.send('Runtime.evaluate', { returnByValue: true, expression: `(() => {
        if (!document.title || /security|moment/i.test(document.title)) return null;
        const h = document.documentElement.outerHTML;
        const ids = {};
        for (const m of h.matchAll(/([A-Za-z_]*[Cc]oncept[A-Za-z_]*)["'\\s:=]+["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/g)) (ids[m[2]] ??= new Set()).add(m[1]);
        const follow = [...document.querySelectorAll('[data-concept-id]')].map((x) => x.dataset.conceptId + ':' + (x.dataset.trackable || x.textContent.trim().slice(0, 30)));
        return { title: document.title, follow: [...new Set(follow)].slice(0, 6), ids: Object.entries(ids).slice(0, 8).map(([k, v]) => k + ':' + [...v].join('|')) };
      })()` }, s)).result.value;
    }
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    console.log(`CONCEPT ${sec} ${JSON.stringify(info)}`);
  }
  // search: date-sliced, page 1 and a deep page, to see result caps
  const SEARCH_JS = `(() => {
    if (!document.title || /security|moment/i.test(document.title)) return null;
    const items = [...document.querySelectorAll('.search-results__list-item')];
    const dates = items.map((li) => li.querySelector('time')?.getAttribute('datetime')).filter(Boolean).sort();
    const tags = items.map((li) => li.querySelector('.o-teaser__tag')?.innerText.trim()).filter(Boolean);
    return { title: document.title, n: items.length, oldest: dates[0], newest: dates.at(-1),
      heading: document.querySelector('.search-results__heading-title, .search-results__heading')?.innerText.trim().slice(0, 120),
      pager: document.querySelector('.search-pagination')?.innerText.replace(/\\s+/g, ' ').trim().slice(0, 120),
      tags: [...new Set(tags)].slice(0, 8), body: items.length ? undefined : document.body.innerText.replace(/\\s+/g, ' ').slice(0, 300) };
  })()`;
  for (const q of [
    'https://www.ft.com/search?q=markets&dateFrom=2022-01-01&dateTo=2022-01-31&sort=date',
    'https://www.ft.com/search?q=markets&dateFrom=2022-01-01&dateTo=2022-01-31&sort=date&page=10',
    'https://www.ft.com/search?q=markets&dateFrom=2022-01-01&dateTo=2022-01-31&sort=date&page=41',
    'https://www.ft.com/search?q=unhedged&dateFrom=2022-01-01&dateTo=2022-01-31&sort=date',
  ]) {
    const ctx = mode === 'fresh' ? await newContext(cdp) : undefined;
    let info = null;
    for (let attempt = 1; attempt <= 3 && !info?.n; attempt++) {
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', ...(ctx ? { browserContextId: ctx } : {}) });
      const { sessionId: s } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      await cdp.send('Page.enable', {}, s);
      await cdp.send('Page.navigate', { url: q }, s);
      for (let i = 0; i < 30; i++) {
        await sleep(2000);
        info = (await cdp.send('Runtime.evaluate', { expression: SEARCH_JS, returnByValue: true }, s)).result.value;
        if (info?.n) break;
      }
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    }
    await disposeContext(cdp, ctx);
    console.log(`SEARCH ${q} ${JSON.stringify(info)}`);
  }
}
cdp.close();
process.exit(0);
