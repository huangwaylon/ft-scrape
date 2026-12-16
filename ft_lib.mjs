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
      if (!w && !img.closest('figure')) continue; // not loaded (lean mode blocks images): keep figures only
      if (media.some((m) => m.src === src)) continue;
      const fig = img.closest('figure');
      media.push({
        src,
        alt: (img.alt || '').trim(),
        caption: ((fig && fig.querySelector('figcaption')?.innerText) || '').trim(),
      });
    }
  }
  // FT concept ids the page carries (topics/authors/sections it's tagged with)
  const concepts = [...new Set([...document.querySelectorAll('[data-concept-id]')].map((e) => e.dataset.conceptId).filter(Boolean))];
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
    concepts,
    paragraphCount: paragraphs.length,
    // a paywalled teaser: body far shorter than the article's declared length
    truncated: !!(jsonld && jsonld.wordCount > 150 &&
      paragraphs.join(' ').split(/\\s+/).length < jsonld.wordCount * 0.5),
    body: paragraphs.join('\\n\\n'),
    media,
    fetchedAt: new Date().toISOString(),
  };
})()`;

const CHALLENGE_RE = /security verification|just a moment|attention required/i;
const FETCH_DEADLINE_MS = 75000; // per attempt: challenge + hydration
const SHELL_GRACE_MS = 10000;    // page ready but no body for this long -> empty shell
// After a Cloudflare challenge the swapped-in document is an empty shell that
// never hydrates (CI, 2026-12-15); the *next* navigation in the same cookie jar
// passes in ~4s. So don't wait long on a post-challenge shell.
const SHELL_GRACE_AFTER_CHALLENGE_MS = 3000;

// Cookie-jar strategy for article fetches (fetchArticleWithRetry opts.contextMode):
//  'shared'  - the browser's default context (one jar for the whole run)
//  'article' - a throwaway context per article, reused across its retries, so the
//              cf_clearance earned by a challenged attempt carries to the retry
//  'attempt' - a throwaway context per attempt. Fast locally (a clean jar's first
//              navigation is rarely challenged) but on CI every attempt was
//              challenged and the clearance was thrown away with the context:
//              ~90% failures (2026-12-15 14:00-00:47 UTC). Don't use on CI.
export const CONTEXT_MODES = ['shared', 'article', 'attempt'];

export async function newContext(cdp) {
  return (await cdp.send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId;
}
export const disposeContext = (cdp, browserContextId) =>
  browserContextId ? cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {}) : Promise.resolve();

// opts.browserContextId: open the tab in this (caller-owned) context.
// opts.freshContext: create a throwaway context for this one call (= 'attempt' mode).
// opts.blockedUrls: Network.setBlockedURLs patterns (e.g. a hanging challenge sub-request).
// opts.headerMode (with spoofHeaders):
//  'extra'    - Network.setExtraHTTPHeaders: Referer+Cookie forced onto EVERY request,
//               incl. Cloudflare's cross-site Turnstile iframe, which Chrome then cancels
//               (net::ERR_BLOCKED_BY_CLIENT): the challenge stalls ~45s (CI trace 2026-12-16)
//  'navigate' - Referer only on our navigation (Page.navigate referrer), consent as a
//               real cookie; the challenge's own requests go out untouched
// opts.challengeBailMs: give up on a Cloudflare challenge page after this long instead of
//   waiting it out. On CI the retry in the same jar passes whether or not the challenge
//   ever completed (2026-12-16 trace: never-completing challenges, retry ok in ~3.5s),
//   so waiting is pure loss. null = wait until FETCH_DEADLINE_MS.
// opts.lean: intercept the tab's requests and let through only FT's own hosts and
//   Cloudflare's challenge hosts, minus images/fonts/media. Ads/analytics/trackers
//   dominate a tab's CPU; on a 4-vCPU runner 8 full tabs saturated it (load 8-11,
//   25% failures, CI 2026-12-16). CSS is kept: innerText depends on it.
// opts.extraJs: an expression evaluated on a successfully loaded page; result in res.extra.
export async function fetchArticle(cdp, url, { spoofHeaders = false, freshContext = false, browserContextId: ctxIn, blockedUrls, headerMode = 'extra', challengeBailMs = null, lean = false, extraJs = null, shellGraceMs = SHELL_GRACE_MS } = {}) {
  const ownCtx = !ctxIn && freshContext ? await newContext(cdp) : undefined;
  const browserContextId = ctxIn ?? ownCtx;
  let targetId, s, offLean = null;
  try {
    ({ targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', ...(browserContextId ? { browserContextId } : {}) }));
    s = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    if (lean) offLean = await enableLean(cdp, s);
    await cdp.send('Page.enable', {}, s);
    await cdp.send('Runtime.enable', {}, s);
    if (spoofHeaders) {
      // Extension-free header spoof (Chrome ignores the DNR rules; Brave doesn't).
      await cdp.send('Network.enable', {}, s);
      await cdp.send('Network.setUserAgentOverride', { userAgent: 'Twitterbot/1.0' }, s);
      if (headerMode === 'navigate') {
        await cdp.send('Network.setCookie', { name: 'FTCookieConsentGDPR', value: 'true', domain: '.ft.com', path: '/', secure: true }, s);
      } else {
        await cdp.send('Network.setExtraHTTPHeaders', {
          headers: { 'Referer': 'https://twitter.com', 'Cookie': 'FTCookieConsentGDPR=true' },
        }, s);
      }
    }
    if (blockedUrls?.length) {
      await cdp.send('Network.enable', {}, s);
      await cdp.send('Network.setBlockedURLs', { urls: blockedUrls }, s);
    }
    const t0 = Date.now();
    const nav = await cdp.send('Page.navigate', { url, ...(spoofHeaders && headerMode === 'navigate' ? { referrer: 'https://twitter.com/' } : {}) }, s);
    if (nav?.errorText) throw new Error(`navigation failed: ${nav.errorText}`);

    // One 1s polling loop, no wait for the load event (ads/trackers delay it
    // by tens of seconds and the article doesn't need it):
    //  - challenge title -> keep waiting (the CF challenge auto-submits)
    //  - body paragraphs or a content barrier -> done
    //  - page ready but still empty after the shell grace -> give up this
    //    attempt; the retry (same jar) is what passes.
    const timing = { challengeMs: null, readyMs: null, hydratedMs: null };
    let article = null, readyAt = null, challengeSeen = false;
    while (Date.now() - t0 < FETCH_DEADLINE_MS) {
      await sleep(1000);
      const p = await cdp.send('Runtime.evaluate', {
        expression: 'document.title + "\\u0000" + document.readyState',
        returnByValue: true,
      }, s);
      const [title, ready] = String(p.result.value ?? '').split('\u0000');
      if (!title || CHALLENGE_RE.test(title)) {
        if (title) challengeSeen = true;
        if (challengeSeen && challengeBailMs !== null && Date.now() - t0 >= challengeBailMs) break;
        continue;
      }
      if (ready === 'loading') continue;
      if (readyAt === null) {
        readyAt = Date.now();
        timing.readyMs = readyAt - t0;
        if (challengeSeen) timing.challengeMs = timing.readyMs;
      }
      const r = await cdp.send('Runtime.evaluate', { expression: EXTRACT_JS, returnByValue: true }, s);
      article = r.result.value;
      if (article && (article.paragraphCount > 0 || article.barrier)) { timing.hydratedMs = Date.now() - t0; break; }
      if (Date.now() - readyAt > (challengeSeen ? SHELL_GRACE_AFTER_CHALLENGE_MS : shellGraceMs)) break;
    }
    if (!article) {
      // challenge never cleared within the deadline: report what the page is
      article = (await cdp.send('Runtime.evaluate', { expression: EXTRACT_JS, returnByValue: true }, s)).result.value;
    } else if (article.paragraphCount > 0) {
      // scroll so lazy-loaded figures resolve, then re-extract for their URLs
      await cdp.send('Runtime.evaluate', {
        expression: 'window.scrollTo(0, document.body.scrollHeight); new Promise((res) => setTimeout(res, 1500)).then(() => window.scrollTo(0, 0))',
        awaitPromise: true,
      }, s).catch(() => {});
      const r = await cdp.send('Runtime.evaluate', { expression: EXTRACT_JS, returnByValue: true }, s);
      if (r.result.value?.paragraphCount >= article.paragraphCount) article = r.result.value;
    }
    timing.totalMs = Date.now() - t0;
    let extra;
    if (extraJs && readyAt !== null) {
      extra = (await cdp.send('Runtime.evaluate', { expression: extraJs, returnByValue: true }, s).catch(() => null))?.result?.value;
    }
    return { ok: true, challengeCleared: readyAt !== null, challengeSeen, article, timing, extra };
  } finally {
    offLean?.();
    if (targetId) await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    await disposeContext(cdp, ownCtx);
  }
}

const LEAN_ALLOW_HOST = /(^|\.)(ft\.com|ft\.net|ftstatic\.com|cloudflare\.com)$/i;
const LEAN_BLOCK_TYPES = new Set(['Image', 'Font', 'Media']);
export function leanAllows(url, resourceType) {
  if (LEAN_BLOCK_TYPES.has(resourceType)) return false;
  let u;
  try { u = new URL(url); } catch { return true; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return true; // data:, blob: never hit the network
  return LEAN_ALLOW_HOST.test(u.hostname);
}
// Fetch-domain interception for one tab session; returns an unsubscribe.
async function enableLean(cdp, s) {
  const off = cdp.on((m) => {
    if (m.method !== 'Fetch.requestPaused' || m.sessionId !== s) return;
    const { requestId, request, resourceType } = m.params;
    (leanAllows(request.url, resourceType)
      ? cdp.send('Fetch.continueRequest', { requestId }, s)
      : cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, s)
    ).catch(() => {}); // tab may be closing
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, s);
  return off;
}

// Contract (callers in poll.mjs / backfill_shard.mjs rely on it):
//  - never returns ok:true for an empty shell: after the last attempt -> { ok:false, error:'empty-shell' }
//  - 'challenge-stuck' is transient: retried like a failure, never surfaced as a barrier
//  - opts.reconnect(deadCdp) (optional) is awaited after a CDP/socket error and must return a fresh open CDP
//  - result.cdp is the CDP to keep using (it changes after a reconnect)
//  - opts.contextMode: see CONTEXT_MODES (default 'article'; legacy freshContext:true = 'attempt')
//  - opts.settle(res) (optional): true = stop and return this result as-is (res.settled)
const fmtTiming = (t) => !t ? '?' : `${(t.totalMs / 1000).toFixed(1)}s`
  + ` (ready ${t.readyMs === null ? '-' : (t.readyMs / 1000).toFixed(1) + 's'}`
  + `${t.challengeMs !== null ? ', after challenge' : ''}`
  + `, body ${t.hydratedMs === null ? '-' : (t.hydratedMs / 1000).toFixed(1) + 's'})`;

export async function fetchArticleWithRetry(cdp, url, attempts = 3, opts = {}) {
  const mode = opts.contextMode ?? (opts.freshContext ? 'attempt' : 'article');
  if (!CONTEXT_MODES.includes(mode)) throw new Error(`bad contextMode ${mode}`);
  const fetchOpts = { spoofHeaders: opts.spoofHeaders, freshContext: mode === 'attempt', blockedUrls: opts.blockedUrls, headerMode: opts.headerMode, challengeBailMs: opts.challengeBailMs ?? null, lean: !!opts.lean, extraJs: opts.extraJs ?? null, ...(opts.shellGraceMs ? { shellGraceMs: opts.shellGraceMs } : {}) };
  let ctx = null; // 'article' mode: one context for all of this article's attempts
  let last = 'unknown';
  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let challenged = false;
      try {
        if (mode === 'article' && !ctx) ctx = await newContext(cdp);
        const res = await fetchArticle(cdp, url, { ...fetchOpts, browserContextId: ctx ?? undefined });
        challenged = res.challengeSeen;
        const a = res.article;
        if (!a) last = 'no-article';
        else if (a.barrier === 'challenge-stuck') last = 'challenge-stuck';
        else if (opts.settle?.(res)) { // caller can classify this page without a body (sweep: off-section)
          console.error(`[ft_lib] attempt ${attempt}/${attempts} settled in ${fmtTiming(res.timing)}`);
          return { ...res, cdp, attempt, settled: true };
        }
        else if (a.paragraphCount === 0 && !a.barrier) last = 'empty-shell';
        else {
          console.error(`[ft_lib] attempt ${attempt}/${attempts} ok in ${fmtTiming(res.timing)}`);
          return { ...res, cdp, attempt };
        }
        console.error(`[ft_lib] attempt ${attempt}/${attempts} ${last} for ${url} (${fmtTiming(res.timing)})`);
      } catch (e) {
        last = String(e.message || e);
        console.error(`[ft_lib] attempt ${attempt}/${attempts} failed for ${url}: ${last}`);
        if (opts.reconnect && /closed|websocket|timed out/i.test(last)) {
          ctx = null; // contexts die with the connection/browser
          try { cdp = await opts.reconnect(cdp); } catch (re) { last = `reconnect failed: ${re.message}`; }
        }
      }
      // A cleared challenge left a clearance cookie in this jar: use it at once.
      if (attempt < attempts) await sleep(challenged && mode !== 'attempt' ? 500 : 2000 * attempt);
    }
  } finally {
    if (ctx) await disposeContext(cdp, ctx);
  }
  return { ok: false, error: last, cdp };
}

// sections.txt rows: [{ name, concept }] in file order.
export function sectionTable() {
  return readFileSync(join(HERE, 'sections.txt'), 'utf8').split('\n')
    .map((l) => l.replace(/#.*/, '').trim()).filter(Boolean)
    .map((l) => { const [name, concept = null] = l.split(/\s+/); return { name, concept }; });
}
// Section list: an explicit comma list, or 'all'/empty = every section in sections.txt.
export function resolveSections(arg) {
  if (arg && arg !== 'all') return arg.split(',').map((x) => x.trim()).filter(Boolean);
  return sectionTable().map((r) => r.name);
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
