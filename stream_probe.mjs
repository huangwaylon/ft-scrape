#!/usr/bin/env node
// stream_probe.mjs — load FT stream pages in a CLEAN Brave profile (no unlock extension) and report
// what each page lists. Usage: node stream_probe.mjs <url> [<url>...]
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { HERE, BRAVE_BIN, CDP, sleep } from './ft_lib.mjs';

const PORT = 9224;
const PROFILE = join(HERE, 'index-profile');

async function ws() {
  const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); return (await r.json()).webSocketDebuggerUrl;
}
async function ensure() {
  try { return await ws(); } catch {}
  spawn(BRAVE_BIN, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, '--no-first-run',
    '--no-default-browser-check', '--restore-last-session=false', 'about:blank'], { detached: true, stdio: 'ignore' }).unref();
  for (let i = 0; i < 60; i++) { await sleep(500); try { return await ws(); } catch {} }
  throw new Error('brave did not start');
}

export const LIST_JS = `(() => {
  const out = [];
  for (const li of document.querySelectorAll('li.o-teaser-collection__item, .stream-item, [data-trackable="stream"] li, .o-teaser')) {
    const a = li.querySelector('a.js-teaser-heading-link, a[data-trackable="heading-link"], .o-teaser__heading a');
    if (!a) continue;
    const t = li.querySelector('time');
    out.push({
      url: a.href.split('?')[0], title: a.innerText.trim(),
      standfirst: li.querySelector('.o-teaser__standfirst')?.innerText.trim() ?? null,
      tag: li.querySelector('.o-teaser__tag')?.innerText.trim() ?? null,
      datetime: t?.getAttribute('datetime') ?? null,
    });
  }
  const seen = new Set();
  return { title: document.title, n: out.length,
    items: out.filter(x => !seen.has(x.url) && seen.add(x.url)),
    next: document.querySelector('a[data-trackable="next-page"], .stream__pagination a[rel="next"], a.o-buttons-pagination__next')?.href ?? null,
    bodyStart: document.body.innerText.slice(0, 300) };
})()`;

// freshContext: throwaway browser context (own cookie jar) for this one call.
// browserContextId: open the tab in a caller-owned context instead (so retries
// of a challenged page keep the clearance cookie).
// Result: { title, n, items, next, bodyStart, loaded, challengeSeen, capped }. loaded=false
// means the page never got past a blank/challenge title — NOT an empty stream.
// capped: FT's "Client error" page, served past a stream's last page (p201+ on CI).
// challengeBailMs: abandon a challenge page after this long (the caller retries in
// the same jar, which passes on CI regardless — see ft_lib fetchArticle).
export async function loadStream(cdp, url, { freshContext = false, browserContextId: ctxIn, challengeBailMs = null, pollMs = 2000 } = {}) {
  const ownCtx = !ctxIn && freshContext
    ? (await cdp.send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId
    : undefined;
  const browserContextId = ctxIn ?? ownCtx;
  let targetId, challengeSeen = false, loaded = false;
  try {
    ({ targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', ...(browserContextId ? { browserContextId } : {}) }));
    const { sessionId: s } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, s);
    await cdp.send('Page.navigate', { url }, s);
    // Wait out the CF challenge, then poll until teasers render (up to ~90s).
    let v = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 90000) {
      await sleep(pollMs);
      const t = await cdp.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, s);
      if (!t.result.value || /security verification|just a moment|attention required/i.test(t.result.value)) {
        if (t.result.value) challengeSeen = true;
        // On CI a challenged stream page sits on an EMPTY title (articles show
        // "Security verification"), so bail on a blank page too, not just a titled challenge.
        if (challengeBailMs !== null && Date.now() - t0 >= challengeBailMs) break;
        continue;
      }
      loaded = true;
      const r = await cdp.send('Runtime.evaluate', { expression: LIST_JS, returnByValue: true }, s);
      v = r.result.value;
      if (v?.items?.length) break;
      if (/client error/i.test(v?.title ?? '')) break; // past the last page: nothing will render
    }
    const out = v ?? { title: '', n: 0, items: [], next: null, bodyStart: '' };
    return { ...out, loaded, challengeSeen, capped: loaded && !out.items?.length && /client error/i.test(out.title ?? '') };
  } finally {
    if (targetId) await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    if (ownCtx) await cdp.send('Target.disposeBrowserContext', { browserContextId: ownCtx }).catch(() => {});
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cdp = new CDP(await ensure()); await cdp.open();
  for (const url of process.argv.slice(2)) {
    const v = await loadStream(cdp, url);
    const dates = v.items.map(x => x.datetime).filter(Boolean).sort();
    console.log(JSON.stringify({ url, title: v.title, n: v.items.length, oldest: dates[0], newest: dates.at(-1), next: v.next,
      sample: v.items.slice(0, 2), bodyStart: v.items.length ? undefined : v.bodyStart }));
  }
  cdp.close();
}
