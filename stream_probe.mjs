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

// freshContext: throwaway browser context (own cookie jar) per page — a clean
// jar's first navigation skips the Cloudflare challenge most later ones get.
export async function loadStream(cdp, url, { freshContext = false } = {}) {
  const browserContextId = freshContext
    ? (await cdp.send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId
    : undefined;
  let targetId;
  try {
    ({ targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', ...(browserContextId ? { browserContextId } : {}) }));
    const { sessionId: s } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, s);
    await cdp.send('Page.navigate', { url }, s);
    // Wait out the CF challenge, then poll until teasers render (up to ~90s).
    let v = null;
    for (let i = 0; i < 45; i++) {
      await sleep(2000);
      const t = await cdp.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, s);
      if (!t.result.value || /security verification|just a moment/i.test(t.result.value)) continue;
      const r = await cdp.send('Runtime.evaluate', { expression: LIST_JS, returnByValue: true }, s);
      v = r.result.value;
      if (v?.items?.length) break;
    }
    return v ?? { title: '', n: 0, items: [], next: null, bodyStart: '' };
  } finally {
    if (targetId) await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    if (browserContextId) await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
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
