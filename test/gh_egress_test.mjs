#!/usr/bin/env node
// gh_egress_test.mjs — FT egress test for a GitHub Actions runner.
//
// Stage A: plain fetch with the winning header set (no JS) — does FT's
//          Cloudflare managed challenge let GitHub runner egress IPs through?
//          (The same test from a Cloudflare Worker got 403 + challenge.)
// Stage B: the real pipeline — Chrome + extension-ft-login over CDP — on the
//          runner. If this yields full text, a scheduled Actions workflow can
//          replace the local Brave fetch entirely.
//
// Prints one JSON line per result (STAGE_A / STAGE_B / VERDICT). Never prints
// article content — stats only.
import { CDP, ensureBrave, fetchArticleWithRetry } from '../ft_lib.mjs';

const HEADERS = {
  'User-Agent': 'Twitterbot/1.0',
  'Referer': 'https://twitter.com',
  'Cookie': 'FTCookieConsentGDPR=true',
};

// Discovery: RSS (known to be fetchable from anywhere).
const rss = await fetch('https://www.ft.com/rss/home');
const rssText = await rss.text();
const urls = [...rssText.matchAll(/https:\/\/www\.ft\.com\/content\/[a-f0-9-]+/g)]
  .map((m) => m[0]);
if (urls.length === 0) {
  console.log('VERDICT ' + JSON.stringify({ error: 'RSS yielded no article URLs', rssStatus: rss.status, rssBytes: rssText.length }));
  process.exit(1);
}

// Stage A
const a = await fetch(urls[0], { headers: HEADERS, redirect: 'follow' });
const aBody = await a.text();
const stageA = {
  url: urls[0],
  status: a.status,
  bytes: aBody.length,
  challenged: aBody.includes('_cf_chl_opt') || aBody.includes('Security verification'),
  hasWordCount: aBody.includes('wordCount'),
};
console.log('STAGE_A ' + JSON.stringify(stageA));

// Stage B (spoofHeaders: Chrome ignores the extension's DNR rules — the
// Twitterbot headers go on the CDP session instead)
const wsUrl = await ensureBrave({ port: 9222 });
const cdp = new CDP(wsUrl);
await cdp.open();
const stageB = [];
for (const url of urls.slice(0, 3)) {
  const res = await fetchArticleWithRetry(cdp, url, 3, { spoofHeaders: true });
  const line = res.ok
    ? { url, ok: true, challengeCleared: res.challengeCleared, paragraphs: res.article?.paragraphCount, bodyChars: res.article?.body?.length ?? 0, barrier: res.article?.barrier ?? null }
    : { url, ok: false, error: res.error };
  console.log('STAGE_B ' + JSON.stringify(line));
  stageB.push(line);
}
cdp.close();

const plainPasses = stageA.status === 200 && !stageA.challenged && stageA.hasWordCount;
const cdpFullText = stageB.filter((x) => x.ok && x.bodyChars > 1000).length;
console.log('VERDICT ' + JSON.stringify({ plainFetchPasses: plainPasses, cdpFullTextArticles: cdpFullText, cdpAttempted: stageB.length }));
process.exit(cdpFullText > 0 ? 0 : 1);
