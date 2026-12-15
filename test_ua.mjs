#!/usr/bin/env node
// test_ua.mjs — clean user-agent / referer / cookie strategy matrix against FT.
// Uses a SEPARATE Brave instance (port 9223, profile ua-test-profile, NO extension)
// so the free-ft extension rules can't contaminate results.
//
// Usage: node test_ua.mjs [strategyName ...]   (default: all)

import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRAVE_BIN = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
const PORT = 9223;
const PROFILE = join(HERE, 'ua-test-profile');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Barriered test article + control (open) article
const WALLED = process.env.WALLED ?? 'https://www.ft.com/content/57b389d7-7037-46c9-9c7d-f4fc1eeed99e';
const CONTROL = process.env.CONTROL ?? 'https://www.ft.com/content/7d7e5e0d-dac2-463b-9b9c-aa9f3924976e';

const CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CONSENT = 'FTCookieConsentGDPR=true';

const STRATEGIES = {
  // --- baseline ---
  'plain':            { ua: CHROME_UA },
  // --- referer-only (classic first-click-free era tricks) ---
  'ref-google':       { ua: CHROME_UA, referer: 'https://www.google.com/', cookie: CONSENT },
  'ref-twitter':      { ua: CHROME_UA, referer: 'https://twitter.com', cookie: CONSENT },
  'ref-twitter-ftalloc': { ua: CHROME_UA, referer: 'https://twitter.com', cookie: `${CONSENT}; FTAllocation=00000000-0000-0000-0000-000000000000` }, // upstream free-ft
  'ref-facebook':     { ua: CHROME_UA, referer: 'https://www.facebook.com', cookie: CONSENT },
  // --- crawler UAs ---
  'googlebot':        { ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', cookie: CONSENT },
  'googlebot-mobile': { ua: 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/41.0.2272.96 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', cookie: CONSENT },
  'google-inspection':{ ua: 'Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)', cookie: CONSENT },
  'bingbot':          { ua: 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)', cookie: CONSENT },
  'duckduckbot':      { ua: 'DuckDuckBot/1.0; (+http://duckduckgo.com/duckduckbot.html)', cookie: CONSENT },
  'ia_archiver':      { ua: 'Mozilla/5.0 (compatible; archive.org_bot +http://archive.org/details/archive.org_bot)', cookie: CONSENT },
  // --- social crawler UAs (get link-preview content) ---
  'facebook-hit':     { ua: 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)', cookie: CONSENT },
  'twitterbot':       { ua: 'Twitterbot/1.0', cookie: CONSENT },
  'linkedinbot':      { ua: 'LinkedInBot/1.0', cookie: CONSENT },
  'slackbot':         { ua: 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', cookie: CONSENT },
  'whatsapp':         { ua: 'WhatsApp/2.21.12.21 A', cookie: CONSENT },
  'telegrambot':      { ua: 'TelegramBot (like TwitterBot)', cookie: CONSENT },
  // --- crawler UA + matching referer combos ---
  'googlebot+ref':    { ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', referer: 'https://www.google.com/', cookie: CONSENT },
  'twitterbot+ref':   { ua: 'Twitterbot/1.0', referer: 'https://twitter.com', cookie: `${CONSENT}; FTAllocation=00000000-0000-0000-0000-000000000000` },
  // --- ablation: which ingredients matter? ---
  'tbot+ref-only':    { ua: 'Twitterbot/1.0', referer: 'https://twitter.com', cookie: CONSENT },
  'tbot+ftalloc-only':{ ua: 'Twitterbot/1.0', cookie: `${CONSENT}; FTAllocation=00000000-0000-0000-0000-000000000000` },
  'tbot+ftalloc-noconsent': { ua: 'Twitterbot/1.0', referer: 'https://twitter.com', cookie: 'FTAllocation=00000000-0000-0000-0000-000000000000' },
};

const requested = process.argv.slice(2);
const names = requested.length ? requested : Object.keys(STRATEGIES);

// ---------- Brave bootstrap (no extension) ----------
async function versionUrl() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
  return (await res.json()).webSocketDebuggerUrl;
}
try {
  await versionUrl();
} catch {
  const child = spawn(BRAVE_BIN, [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--no-first-run', '--no-default-browser-check',
    '--disable-session-crashed-bubble', '--restore-last-session=false',
    '--disable-extensions',
    'about:blank',
  ], { detached: true, stdio: 'ignore' });
  child.unref();
  for (let i = 0; i < 60; i++) { await sleep(500); try { await versionUrl(); break; } catch {} }
}
const ws = new WebSocket(await versionUrl());
let nextId = 1;
const pending = new Map();
const listeners = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  } else if (msg.method) listeners.forEach((fn) => fn(msg));
};
await new Promise((res) => (ws.onopen = res));
const send = (method, params = {}, sessionId) => {
  const id = nextId++;
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
};

const CHECK_JS = `(() => {
  const ps = [...document.querySelectorAll('article p, [data-component="article-body"] p, main p')]
    .map((p) => p.innerText.trim()).filter((t) => t.length > 60);
  const txt = document.body.innerText.slice(0, 3000);
  return {
    title: document.title,
    challenge: /security verification|just a moment|attention required/i.test(document.title),
    registerWall: /register to unlock this article/i.test(txt),
    subscribeWall: /subscribe to read/i.test(document.title),
    longParagraphs: ps.length,
    bodyChars: ps.join(' ').length,
    sample: ps[0]?.slice(0, 140) ?? null,
  };
})()`;

async function testOne(name, url) {
  const st = STRATEGIES[name];
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: s } = await send('Target.attachToTarget', { targetId, flatten: true });
  try {
    await send('Page.enable', {}, s);
    await send('Network.enable', {}, s);
    await send('Network.clearBrowserCookies', {}, s);
    if (st.ua) await send('Emulation.setUserAgentOverride', { userAgent: st.ua }, s);
    const headers = {};
    if (st.referer) headers['Referer'] = st.referer;
    if (st.cookie) headers['Cookie'] = st.cookie;
    if (Object.keys(headers).length) await send('Network.setExtraHTTPHeaders', { headers }, s);
    await send('Page.navigate', { url }, s);

    // wait for challenge to clear, up to 60s
    let out = null;
    for (let i = 0; i < 24; i++) {
      await sleep(2500);
      const r = await send('Runtime.evaluate', { expression: CHECK_JS, returnByValue: true }, s).catch(() => null);
      out = r?.result?.value ?? null;
      if (out && !out.challenge) break;
    }
    return out;
  } finally {
    await send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

console.error(`[test_ua] walled=${WALLED}`);
for (const name of names) {
  if (!STRATEGIES[name]) { console.error(`[test_ua] unknown strategy ${name}`); continue; }
  try {
    const r = await testOne(name, WALLED);
    const verdict = r == null ? 'EVAL-FAIL'
      : r.challenge ? 'CHALLENGE-STUCK'
      : r.registerWall ? 'REGISTER-WALL'
      : r.subscribeWall ? 'SUBSCRIBE-WALL'
      : r.bodyChars > 1500 ? `UNLOCKED (${r.longParagraphs}p/${r.bodyChars}c)`
      : `OPEN-BUT-THIN (${r.longParagraphs}p/${r.bodyChars}c)`;
    console.log(JSON.stringify({ strategy: name, verdict, ...r }));
    // if it unlocked the walled article, sanity-check the control article too
    if (r && !r.challenge && !r.registerWall && !r.subscribeWall && r.bodyChars > 1500) {
      const c = await testOne(name, CONTROL);
      console.log(JSON.stringify({ strategy: name + ' [control]', controlParagraphs: c?.longParagraphs, controlChars: c?.bodyChars, title: c?.title }));
    }
  } catch (e) {
    console.log(JSON.stringify({ strategy: name, verdict: 'ERROR', error: String(e.message || e) }));
  }
  await sleep(1500);
}
ws.close();
