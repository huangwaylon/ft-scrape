// page.mjs — load article and listing pages in the browser and extract them. Site specifics
// (selectors, unlock headers, hosts) come from the site profile passed in as `site`.
import { cookieJar, evalValue, withTab } from './browser.mjs';
import { sleep } from './util.mjs';

// Interstitial titles of the CDN bot challenge (Cloudflare) in front of the site.
export const CHALLENGE_RE = /security verification|just a moment|attention required/i;

// In-page scripts are plain functions serialized with their config: they may only use
// their `cfg` argument (and browser globals). Regexes travel as [source, flags].
export const rx = (r) => [r.source, r.flags];
export const pageScript = (fn, cfg) => `(${fn})(${JSON.stringify(cfg)})`;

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
    jsonld: jsonld ? { wordCount: jsonld.wordCount ?? null } : null,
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
export const extractJs = ({ extract: x }) => pageScript(extractInPage, {
  body: x.body, minBodyChars: x.minBodyChars, tagAttr: x.tagAttr, noise: x.noise.map(rx),
  barriers: x.barriers.map((b) => ({ name: b.name, on: b.on, re: rx(b.re) })), challenge: rx(CHALLENGE_RE),
});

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
const listJs = ({ listing: l }) => pageScript(listInPage, { item: l.item, link: l.link, standfirst: l.standfirst, tag: l.tag });

const ATTEMPTS = 3;
const FETCH_DEADLINE_MS = 75000; // per attempt: challenge + hydration
// Once a challenge page shows, give up after this long: the retry in the same cookie jar
// passes in ~3s whether or not the challenge ever completes (CI, 2026-12).
const BAIL_MS = 1000;
const SHELL_GRACE_AFTER_CHALLENGE_MS = 3000;

// Load one article in a new tab and extract it: the site's unlock User-Agent + headers,
// lean tab (only site.leanHosts load, no images/fonts/media — a full tab is CPU-heavy).
// `context` is the caller's cookie jar; a loaded page with no body after `shellGraceMs` is an
// empty shell; `extraJs` is evaluated on any page that loaded (result in res.extra).
async function fetchArticle(cdp, url, { site, context, shellGraceMs = 10000, extraJs = null }) {
  const js = extractJs(site);
  return withTab(cdp, { context, leanHosts: site.leanHosts }, async (s) => {
    await cdp.send('Network.enable', {}, s);
    await cdp.send('Network.setUserAgentOverride', { userAgent: site.unlock.userAgent }, s);
    await cdp.send('Network.setExtraHTTPHeaders', { headers: site.unlock.headers }, s);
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
        if (timing.challenge && Date.now() - t0 >= BAIL_MS) break;
        continue;
      }
      if (ready === 'loading') continue;
      readyAt ??= Date.now();
      timing.readyMs ??= readyAt - t0;
      article = await evalValue(cdp, s, js);
      if (article && (article.paragraphCount > 0 || article.barrier)) { timing.hydratedMs = Date.now() - t0; break; }
      if (Date.now() - readyAt > (timing.challenge ? SHELL_GRACE_AFTER_CHALLENGE_MS : shellGraceMs)) break;
    }
    if (!article) article = await evalValue(cdp, s, js); // challenge never cleared: report the page
    else if (article.paragraphCount > 0 && article.lazyImages > 0) {
      // lazy figures: scroll so they resolve, then re-extract for their URLs
      await evalValue(cdp, s, 'window.scrollTo(0, document.body.scrollHeight); new Promise((r) => setTimeout(r, 1500)).then(() => window.scrollTo(0, 0))');
      const again = await evalValue(cdp, s, js);
      if (again?.paragraphCount >= article.paragraphCount) article = again;
    }
    timing.totalMs = Date.now() - t0;
    const extra = extraJs && readyAt !== null ? await evalValue(cdp, s, extraJs) : undefined;
    return { article, timing, extra };
  });
}

const fmt = (t) => `${(t.totalMs / 1000).toFixed(1)}s${t.challenge ? ' (challenge)' : ''}`;

// Up to 3 loads of one article in one cookie jar (a challenged attempt leaves the clearance
// cookie its retry needs). `conn` is an openBrowser() connection. Returns:
//  - { article, timing, extra } for a full article or a content barrier
//  - { ...res, settled: true } when opts.settle(res) says the page is decided as-is
//  - { error } after the last attempt: challenge-stuck / empty-shell / truncated /
//    no-article / the exception message
export async function fetchArticleWithRetry(conn, url, { settle, label = '', ...opts } = {}) {
  const jar = cookieJar(conn);
  let last = 'unknown';
  try {
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      let challenged = false, cdp = conn.cdp;
      try {
        const got = await jar.get();
        cdp = got.cdp;
        const res = await fetchArticle(cdp, url, { ...opts, context: got.ctx });
        challenged = res.timing.challenge;
        const a = res.article;
        if (!a) last = 'no-article';
        else if (a.barrier === 'challenge-stuck') last = 'challenge-stuck';
        else if (settle?.(res)) return { ...res, settled: true };
        else if (a.paragraphCount === 0 && !a.barrier) last = 'empty-shell';
        else if (a.truncated && !a.barrier) last = 'truncated';
        else return res;
        console.log(`[${label}] attempt ${attempt}/${ATTEMPTS} ${last} ${fmt(res.timing)} ${url}`);
      } catch (e) {
        last = String(e.message || e);
        console.log(`[${label}] attempt ${attempt}/${ATTEMPTS} error ${last} ${url}`);
        await jar.failed(cdp);
      }
      // a cleared challenge left a clearance cookie in this jar: retry at once
      if (attempt < ATTEMPTS) await sleep(challenged ? 500 : 2000 * attempt);
    }
  } finally {
    await jar.dispose();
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
// still blank/challenged after BAIL_MS is abandoned (the caller retries in the same jar).
// Returns { title, items, loaded, capped }: loaded=false means it never rendered (NOT an
// empty listing); capped = the site's past-the-last-page error (site.listing.cappedTitleRe).
export async function loadListing(cdp, url, { site, context }) {
  const js = listJs(site);
  return withTab(cdp, { context }, async (s) => {
    await cdp.send('Page.navigate', { url }, s);
    const t0 = Date.now();
    let v = null;
    while (Date.now() - t0 < 90000) {
      await sleep(1000);
      const title = await evalValue(cdp, s, 'document.title');
      if (!title || CHALLENGE_RE.test(title)) { if (Date.now() - t0 >= BAIL_MS) break; continue; }
      v = (await evalValue(cdp, s, js)) ?? v; // a failed evaluate mid-render keeps what rendered
      if (v?.items?.length || site.listing.cappedTitleRe.test(v?.title ?? '')) break;
    }
    const out = v ?? { title: '', items: [] };
    return { ...out, loaded: !!v, capped: !!v && !out.items.length && site.listing.cappedTitleRe.test(out.title) };
  });
}
