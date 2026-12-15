#!/usr/bin/env node
// ft_lib.mjs — shared CDP/Brave plumbing for FT scraping. No npm dependencies (Node >= 22).
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const BRAVE_BIN = process.env.FT_BROWSER_BIN ?? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
// Extension variant with Cookie:append + no Set-Cookie stripping so a logged-in
// FT session survives. Override with FT_EXTENSION_DIR to use the original.
export const EXTENSION_DIR = process.env.FT_EXTENSION_DIR ?? join(HERE, 'extension-ft-login');
export const PROFILE_DIR = process.env.FT_PROFILE_DIR ?? join(HERE, 'brave-profile');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function browserVersionUrl(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`);
  if (!res.ok) throw new Error(`CDP /json/version -> ${res.status}`);
  return (await res.json()).webSocketDebuggerUrl;
}

export async function ensureBrave({ port = 9222, headless = false } = {}) {
  try {
    return await browserVersionUrl(port);
  } catch { /* not running yet — launch it */ }
  const braveArgs = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${PROFILE_DIR}`,
    // FT_NO_EXTENSION=1 for clean-profile work (index/stream crawling)
    ...(process.env.FT_NO_EXTENSION === '1' ? [] : [`--load-extension=${EXTENSION_DIR}`]),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-session-crashed-bubble',
    '--restore-last-session=false',
  ];
  if (headless) braveArgs.push('--headless=new');
  braveArgs.push('about:blank');
  const child = spawn(BRAVE_BIN, braveArgs, { detached: true, stdio: 'ignore' });
  child.unref();
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      return await browserVersionUrl(port);
    } catch { /* keep waiting */ }
  }
  throw new Error('Brave did not come up on the debug port within 30s');
}

// Minimal CDP client over one websocket, with session routing.
export class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = [];
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners) fn(msg);
      }
    };
  }
  open() {
    return new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = () => rej(new Error('CDP websocket error'));
      // Chrome died / socket dropped: fail every in-flight call instead of hanging forever.
      this.ws.onclose = () => {
        this.closed = true;
        rej(new Error('CDP connection closed before open')); // no-op once open

        for (const { reject } of this.pending.values()) reject(new Error('CDP connection closed'));
        this.pending.clear();
      };
    });
  }
  send(method, params = {}, sessionId = undefined, timeoutMs = 60000) {
    if (this.closed) return Promise.reject(new Error('CDP connection closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (e) {
        this.pending.delete(id); clearTimeout(timer); reject(e);
      }
    });
  }
  // Returns an unsubscribe function (listeners used to leak one per attempt).
  on(fn) {
    this.listeners.push(fn);
    return () => { this.listeners = this.listeners.filter((f) => f !== fn); };
  }
  close() { try { this.ws.close(); } catch {} }
}

export const EXTRACT_JS = `(() => {
  const meta = (n) => document.querySelector('meta[property="' + n + '"],meta[name="' + n + '"]')?.content ?? null;
  let jsonld = null;
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const d = JSON.parse(s.textContent);
      const arr = Array.isArray(d) ? d : [d];
      const art = arr.find((x) => /Article/.test(x['@type'] || ''));
      if (art) { jsonld = art; break; }
    } catch {}
  }
  const sel = [
    '[data-component="article-body"]',
    '.article-body',
    'article .n-content-body',
    'article',
  ];
  let bodyEl = null;
  for (const s of sel) { bodyEl = document.querySelector(s); if (bodyEl && bodyEl.innerText.trim().length > 400) break; }
  const NOISE = [
    /^published/i, // covers both "Published 13 hours ago" and "Published13 HOURS AGO"
    /^recommended$/i,
    /^©\\s?/,
    /Editor of the FT, selects (her|his) favourite stories/i,
    /^(Simply )?[Ss]ign up (to|for) /i,
    /^This article is an on-site version/i,
  ];
  const paragraphs = bodyEl
    ? [...bodyEl.querySelectorAll('p')]
        .map((p) => p.innerText.trim())
        .filter((t) => t.length > 0 && !NOISE.some((re) => re.test(t)))
    : [];
  const paywalled = !!document.querySelector('[class*="paywall"], [id*="paywall"], .barrier-page, [data-component="paywall"], [data-component="heroOffer"], [data-component="subscriptionOptions"]');
  const media = [];
  {
    const scope = bodyEl ?? document.querySelector('article') ?? document;
    for (const img of scope.querySelectorAll('img')) {
      const src = img.currentSrc || img.src || '';
      if (!src.startsWith('https://')) continue;
      const w = img.naturalWidth || 0;
      if (w && w < 200) continue; // icons / tracking pixels
      if (media.some((m) => m.src === src)) continue;
      const fig = img.closest('figure');
      media.push({
        src,
        alt: (img.alt || '').trim(),
        caption: ((fig && fig.querySelector('figcaption')?.innerText) || '').trim(),
      });
    }
  }
  const barrierText = document.body.innerText.slice(0, 3000);
  const barrier = /register to unlock this article/i.test(barrierText) ? 'register'
    : /subscribe to read/i.test(document.title) ? 'subscribe'
    : /security verification|just a moment|attention required/i.test(document.title) ? 'challenge-stuck'
    : null;
  return {
    url: location.href,
    barrier,
    title: meta('og:title') ?? document.title,
    description: meta('og:description') ?? meta('description'),
    published: meta('article:published_time'),
    modified: meta('article:modified_time'),
    site: meta('og:site_name'),
    pageTitle: document.title,
    paywallMarker: paywalled,
    jsonld: jsonld ? {
      type: jsonld['@type'], headline: jsonld.headline, datePublished: jsonld.datePublished,
      author: jsonld.author, wordCount: jsonld.wordCount,
      hasArticleBody: typeof jsonld.articleBody === 'string' && jsonld.articleBody.length > 400,
    } : null,
    paragraphCount: paragraphs.length,
    // a paywalled teaser: body far shorter than the article's declared length
    truncated: !!(jsonld && jsonld.wordCount > 150 &&
      paragraphs.join(' ').split(/\\s+/).length < jsonld.wordCount * 0.5),
    body: paragraphs.join('\\n\\n'),
    media,
    fetchedAt: new Date().toISOString(),
  };
})()`;

export async function fetchArticle(cdp, url, { spoofHeaders = false } = {}) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  let s;
  try {
    s = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    await cdp.send('Page.enable', {}, s);
    await cdp.send('Runtime.enable', {}, s);
    if (spoofHeaders) {
      // Extension-free header spoof (Chrome ignores the DNR rules; Brave doesn't).
      await cdp.send('Network.enable', {}, s);
      await cdp.send('Network.setUserAgentOverride', { userAgent: 'Twitterbot/1.0' }, s);
      await cdp.send('Network.setExtraHTTPHeaders', {
        headers: { 'Referer': 'https://twitter.com', 'Cookie': 'FTCookieConsentGDPR=true' },
      }, s);
    }
    let off = () => {}, loadTimer;
    const loaded = new Promise((res) => {
      off = cdp.on((msg) => {
        if (msg.method === 'Page.loadEventFired' && msg.sessionId === s) res();
      });
      loadTimer = setTimeout(res, 45000); // don't hang forever
    });
    try {
      const nav = await cdp.send('Page.navigate', { url }, s);
      if (nav?.errorText) throw new Error(`navigation failed: ${nav.errorText}`);
      await loaded;
    } finally { off(); clearTimeout(loadTimer); }

    // Wait for the security-verification challenge to clear (it auto-submits and reloads).
    let info = null;
    for (let i = 0; i < 24; i++) {
      await sleep(2500);
      const r = await cdp.send('Runtime.evaluate', {
        expression: 'document.title + "\\u0000" + location.href',
        returnByValue: true,
      }, s);
      const [title, href] = String(r.result.value ?? '').split('\u0000');
      if (title && !/security verification|just a moment|attention required/i.test(title)) {
        info = { title, href };
        break;
      }
    }
    // Poll extraction until the article body hydrates (the challenge swaps the
    // article into the same document; a fixed sleep loses races on slow
    // machines/datacenter IPs). Stop early on a detected barrier.
    // Once the body exists, scroll the page so lazy-loaded figures resolve.
    let article = null;
    let scrolled = false;
    for (let i = 0; i < 16; i++) {
      await sleep(2500);
      const r = await cdp.send('Runtime.evaluate', { expression: EXTRACT_JS, returnByValue: true }, s);
      article = r.result.value;
      if (article && (article.paragraphCount > 0 || article.barrier)) {
        if (scrolled) break;
        scrolled = true;
        await cdp.send('Runtime.evaluate', {
          expression: 'window.scrollTo(0, document.body.scrollHeight); new Promise((res) => setTimeout(res, 2000)).then(() => window.scrollTo(0, 0))',
          awaitPromise: true,
        }, s).catch(() => {});
      }
    }
    return { ok: true, challengeCleared: !!info, article };
  } finally {
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

// Contract (callers in poll.mjs / backfill_shard.mjs rely on it):
//  - never returns ok:true for an empty shell: after the last attempt -> { ok:false, error:'empty-shell' }
//  - 'challenge-stuck' is transient: retried like a failure, never surfaced as a barrier
//  - opts.reconnect() (optional) is awaited after a CDP/socket error and must return a fresh open CDP
//  - result.cdp is the CDP to keep using (it changes after a reconnect)
export async function fetchArticleWithRetry(cdp, url, attempts = 3, opts = {}) {
  let last = 'unknown';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetchArticle(cdp, url, opts);
      const a = res.article;
      if (!a) last = 'no-article';
      else if (a.barrier === 'challenge-stuck') last = 'challenge-stuck';
      else if (a.paragraphCount === 0 && !a.barrier) last = 'empty-shell';
      else return { ...res, cdp };
      console.error(`[ft_lib] attempt ${attempt}/${attempts} ${last} for ${url}`);
    } catch (e) {
      last = String(e.message || e);
      console.error(`[ft_lib] attempt ${attempt}/${attempts} failed for ${url}: ${last}`);
      if (opts.reconnect && /closed|websocket|timed out/i.test(last)) {
        try { cdp = await opts.reconnect(); } catch (re) { last = `reconnect failed: ${re.message}`; }
      }
    }
    if (attempt < attempts) await sleep(2000 * attempt);
  }
  return { ok: false, error: last, cdp };
}

export const ftSlug = (url) =>
  url.match(/content\/([0-9a-f-]{36})/)?.[1] ?? url.replace(/[^a-z0-9]+/gi, '_').slice(-60);

// Outcome of a fetchArticleWithRetry result (callers in poll.mjs / backfill_shard.mjs):
// 'ok' only for a full article; a content barrier (register/subscribe) is
// 'barrier'; everything else (fetch errors, empty shells, truncated paywalled
// teasers) is 'failed'. Only 'ok' ever writes an article file.
export const articleStatus = (res) =>
  res.ok && res.article && res.article.paragraphCount > 0 && !res.article.barrier && !res.article.truncated ? 'ok'
  : res.ok && res.article?.barrier ? 'barrier'
  : 'failed';

// Parse a .jsonl file, skipping blank and unparseable lines (partial writes,
// merge damage) instead of dying on them. Missing file -> [].
export function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').flatMap((l) => {
    if (!l.trim()) return [];
    try { return [JSON.parse(l)]; } catch { return []; }
  });
}
