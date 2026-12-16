// page.mjs — load article and listing pages in the browser and extract them. Site specifics
// (selectors, unlock headers, hosts) come from the site profile passed in as `site`.
import { disposeContext, evalValue, newContext, withTab } from './browser.mjs';
import { sleep } from './util.mjs';

// Interstitial titles of the CDN bot challenge (Cloudflare) in front of the site.
export const CHALLENGE_RE = /security verification|just a moment|attention required/i;

// In-page scripts are plain functions serialized with their config: they may only use
// their `cfg` argument. Regexes travel as [source, flags].
const rx = (r) => [r.source, r.flags];
const pageScript = (fn, cfg) => `(${fn})(${JSON.stringify(cfg)})`;
const memo = new WeakMap();
const cached = (site, key, build) => {
  const m = memo.get(site) ?? memo.set(site, {}).get(site);
  return (m[key] ??= build());
};

function extractInPage(cfg) {
  const re = (p) => new RegExp(p[0], p[1]);
  const meta = (n) => document.querySelector(`meta[property="${n}"],meta[name="${n}"]`)?.content ?? null;
  let jsonld = null;
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const d = JSON.parse(s.textContent);
      const art = (Array.isArray(d) ? d : [d]).find((x) => /Article/.test(x['@type'] || ''));
      if (art) { jsonld = art; break; }
    } catch { /* not JSON */ }
  }
  let bodyEl = null;
  for (const s of cfg.body) { bodyEl = document.querySelector(s); if (bodyEl && bodyEl.innerText.trim().length > cfg.minBodyChars) break; }
  const noise = cfg.noise.map(re);
  const paragraphs = bodyEl
    ? [...bodyEl.querySelectorAll('p')].map((p) => p.innerText.trim()).filter((t) => t && !noise.some((r) => r.test(t)))
    : [];
  const media = [];
  let lazyImages = 0;
  for (const img of (bodyEl ?? document.querySelector('article') ?? document).querySelectorAll('img')) {
    const src = img.currentSrc || img.src || '';
    if (!src.startsWith('https://')) { if (img.dataset.src || img.loading === 'lazy') lazyImages++; continue; }
    const w = img.naturalWidth || 0;
    if (w && w < 200) continue; // icons / tracking pixels
    if (!w && !img.closest('figure')) continue; // not loaded (lean tabs block images): figures only
    if (media.some((m) => m.src === src)) continue;
    media.push({ src, alt: (img.alt || '').trim(), caption: (img.closest('figure')?.querySelector('figcaption')?.innerText || '').trim() });
  }
  const text = { body: document.body.innerText.slice(0, 3000), title: document.title };
  const barrier = cfg.barriers.find((b) => re(b.re).test(text[b.on]))?.name
    ?? (re(cfg.challenge).test(document.title) ? 'challenge-stuck' : null);
  const words = paragraphs.join(' ').split(/\s+/).length;
  return {
    url: location.href,
    barrier,
    title: meta('og:title') ?? document.title,
    published: meta('article:published_time') ?? jsonld?.datePublished ?? null,
    modified: meta('article:modified_time'),
    jsonld: jsonld ? { datePublished: jsonld.datePublished ?? null, wordCount: jsonld.wordCount ?? null } : null,
    tags: [...new Set([...document.querySelectorAll(`[${cfg.tagAttr}]`)].map((e) => e.getAttribute(cfg.tagAttr)).filter(Boolean))],
    paragraphCount: paragraphs.length,
    // a paywalled teaser: body far shorter than the article's declared length
    truncated: !!(jsonld?.wordCount > 150 && words < jsonld.wordCount * 0.5),
    body: paragraphs.join('\n\n'),
    media,
    lazyImages,
    fetchedAt: new Date().toISOString(),
  };
}
export const extractJs = (site) => cached(site, 'extract', () => pageScript(extractInPage, {
  ...site.extract, noise: site.extract.noise.map(rx), barriers: site.extract.barriers.map((b) => ({ ...b, re: rx(b.re) })),
  challenge: rx(CHALLENGE_RE),
}));

function listInPage(cfg) {
  const out = [], seen = new Set();
  for (const li of document.querySelectorAll(cfg.item)) {
    const a = li.querySelector(cfg.link);
    if (!a) continue;
    const url = a.href.split('?')[0];
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ url, title: a.innerText.trim(),
      standfirst: li.querySelector(cfg.standfirst)?.innerText.trim() ?? null,
      tag: li.querySelector(cfg.tag)?.innerText.trim() ?? null,
      datetime: li.querySelector('time')?.getAttribute('datetime') ?? null });
  }
  return { title: document.title, items: out };
}
const listJs = (site) => cached(site, 'list', () => pageScript(listInPage, site.listing));

const FETCH_DEADLINE_MS = 75000; // per attempt: challenge + hydration
const SHELL_GRACE_AFTER_CHALLENGE_MS = 3000;

// Load one article in a new tab and extract it. Production defaults:
//  - spoof: the site's unlock User-Agent + headers (Network.setExtraHTTPHeaders)
//  - lean: only site.leanHosts load, no images/fonts/media (a full tab is CPU-heavy)
//  - bailMs: once a challenge page shows, give up after this long — the retry in the same
//    cookie jar passes in ~3s whether or not the challenge ever completes (CI, 2026-12)
//  - shellGraceMs: a loaded page with no body after this long is an empty shell
// `context` is the caller's browser context (cookie jar); `extraJs` is evaluated on any
// page that loaded (result in res.extra).
export async function fetchArticle(cdp, url, { site, context, spoof = true, lean = true, bailMs = 1000, shellGraceMs = 10000, extraJs = null } = {}) {
  return withTab(cdp, { context, leanHosts: lean ? site.leanHosts : null }, async (s) => {
    if (spoof) {
      await cdp.send('Network.enable', {}, s);
      await cdp.send('Network.setUserAgentOverride', { userAgent: site.unlock.userAgent }, s);
      await cdp.send('Network.setExtraHTTPHeaders', { headers: site.unlock.headers }, s);
    }
    const t0 = Date.now();
    const nav = await cdp.send('Page.navigate', { url }, s);
    if (nav?.errorText) throw new Error(`navigation failed: ${nav.errorText}`);
    // 1s polling, no wait for the load event (ads/trackers delay it; the body doesn't need it)
    const timing = { readyMs: null, hydratedMs: null, challenge: false };
    let article = null, readyAt = null;
    while (Date.now() - t0 < FETCH_DEADLINE_MS) {
      await sleep(1000);
      const [title, ready] = String(await evalValue(cdp, s, 'document.title + "\\u0000" + document.readyState') ?? '').split('\u0000');
      if (!title || CHALLENGE_RE.test(title)) {
        if (title) timing.challenge = true;
        if (timing.challenge && bailMs !== null && Date.now() - t0 >= bailMs) break;
        continue;
      }
      if (ready === 'loading') continue;
      readyAt ??= Date.now();
      timing.readyMs ??= readyAt - t0;
      article = await evalValue(cdp, s, extractJs(site));
      if (article && (article.paragraphCount > 0 || article.barrier)) { timing.hydratedMs = Date.now() - t0; break; }
      if (Date.now() - readyAt > (timing.challenge ? SHELL_GRACE_AFTER_CHALLENGE_MS : shellGraceMs)) break;
    }
    if (!article) article = await evalValue(cdp, s, extractJs(site)); // challenge never cleared: report the page
    else if (article.paragraphCount > 0 && article.lazyImages > 0) {
      // lazy figures: scroll so they resolve, then re-extract for their URLs
      await evalValue(cdp, s, 'window.scrollTo(0, document.body.scrollHeight); new Promise((r) => setTimeout(r, 1500)).then(() => window.scrollTo(0, 0))');
      const again = await evalValue(cdp, s, extractJs(site));
      if (again?.paragraphCount >= article.paragraphCount) article = again;
    }
    timing.totalMs = Date.now() - t0;
    const extra = extraJs && readyAt !== null ? await evalValue(cdp, s, extraJs) : undefined;
    return { article, timing, extra };
  });
}

const fmt = (t) => !t ? '?' : `${(t.totalMs / 1000).toFixed(1)}s${t.challenge ? ' (challenge)' : ''}`;

// Up to `attempts` loads of one article in one fresh cookie jar (a challenged attempt
// leaves the clearance cookie its retry needs). Contract:
//  - returns { article, timing, extra, attempt } on a full article or a content barrier,
//    { ...res, settled: true } when opts.settle(res) says the page is decided as-is,
//    otherwise { error } after the last attempt (challenge-stuck / empty-shell / truncated)
//  - conn = openBrowser() connection; on a dead connection it reconnects (conn.reconnect)
export async function fetchArticleWithRetry(conn, url, { attempts = 3, settle, label = '', ...opts } = {}) {
  let ctx = null, last = 'unknown';
  const tag = label ? `[${label}]` : '';
  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let challenged = false;
      const cdp = conn.cdp;
      try {
        ctx ??= await newContext(cdp);
        const res = await fetchArticle(cdp, url, { ...opts, context: ctx });
        challenged = res.timing.challenge;
        const a = res.article;
        if (!a) last = 'no-article';
        else if (a.barrier === 'challenge-stuck') last = 'challenge-stuck';
        else if (settle?.(res)) return { ...res, attempt, settled: true };
        else if (a.paragraphCount === 0 && !a.barrier) last = 'empty-shell';
        else if (a.truncated) last = 'truncated';
        else return { ...res, attempt };
        console.log(`${tag} attempt ${attempt}/${attempts} ${last} ${fmt(res.timing)} ${url}`);
      } catch (e) {
        last = String(e.message || e);
        console.log(`${tag} attempt ${attempt}/${attempts} error ${last} ${url}`);
        if (cdp.closed || /closed|websocket/i.test(last)) { ctx = null; await conn.reconnect(cdp).catch(() => {}); }
      }
      // a cleared challenge left a clearance cookie in this jar: retry at once
      if (attempt < attempts) await sleep(challenged ? 500 : 2000 * attempt);
    }
  } finally {
    if (ctx) await disposeContext(conn.cdp, ctx);
  }
  return { error: last };
}

// 'ok' for a full article, 'barrier' for a content barrier, else 'failed'.
export const articleStatus = (res) => {
  const a = res.article;
  if (!res.error && a?.paragraphCount > 0 && !a.barrier && !a.truncated) return 'ok';
  return a?.barrier && a.barrier !== 'challenge-stuck' ? 'barrier' : 'failed';
};

// Load one listing page. On CI a challenged listing sits on an EMPTY title, so a page
// still blank/challenged after bailMs is abandoned (the caller retries in the same jar).
// Returns { title, items, loaded, capped }: loaded=false means it never rendered (NOT an
// empty listing); capped = the site's past-the-last-page error (site.listing.cappedTitleRe).
export async function loadListing(cdp, url, { site, context, bailMs = 1000 } = {}) {
  return withTab(cdp, { context }, async (s) => {
    await cdp.send('Page.navigate', { url }, s);
    const t0 = Date.now();
    let v = null;
    while (Date.now() - t0 < 90000) {
      await sleep(1000);
      const title = await evalValue(cdp, s, 'document.title');
      if (!title || CHALLENGE_RE.test(title)) { if (bailMs !== null && Date.now() - t0 >= bailMs) break; continue; }
      v = await evalValue(cdp, s, listJs(site));
      if (v?.items?.length || site.listing.cappedTitleRe.test(v?.title ?? '')) break;
    }
    const out = v ?? { title: '', items: [] };
    return { ...out, loaded: !!v, capped: !!v && !out.items.length && site.listing.cappedTitleRe.test(out.title) };
  });
}
