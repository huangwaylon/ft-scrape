#!/usr/bin/env node
// test_strategy.mjs <url> <strategy> — try header strategies against a barriered FT page.
// Strategies: googlebot | facebook | twitter | reload | none
const [url, strategy] = process.argv.slice(2);
const port = 9222;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const ws = new WebSocket(version.webSocketDebuggerUrl);
let nextId = 1;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  }
};
await new Promise((res) => (ws.onopen = res));
const send = (method, params = {}, sessionId) => {
  const id = nextId++;
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
};

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId: s } = await send('Target.attachToTarget', { targetId, flatten: true });
await send('Page.enable', {}, s);
await send('Network.enable', {}, s);

const GOOGLEBOT_UA = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
if (strategy === 'googlebot') {
  await send('Emulation.setUserAgentOverride', { userAgent: GOOGLEBOT_UA }, s);
  await send('Network.setExtraHTTPHeaders', { headers: { Referer: 'https://www.google.com/' } }, s);
} else if (strategy === 'facebook') {
  await send('Network.setExtraHTTPHeaders', { headers: { Referer: 'https://www.facebook.com/' } }, s);
} else if (strategy === 'twitter') {
  await send('Network.setExtraHTTPHeaders', { headers: { Referer: 'https://twitter.com/' } }, s);
}
// note: the free-ft extension also applies its LinkedIn-referer rule on top (main_frame).

await send('Page.navigate', { url }, s);
await sleep(12000);
if (strategy === 'reload') {
  await send('Page.reload', {}, s);
  await sleep(10000);
}

const CHECK = `(() => {
  const bodyP = [...document.querySelectorAll('article p, [data-component="article-body"] p, main p')].map(p=>p.innerText.trim()).filter(t=>t.length>80);
  return { title: document.title, barrier: /subscribe to read|register to unlock/i.test(document.title + ' ' + document.body.innerText.slice(0,2000)), longParagraphs: bodyP.length, sample: bodyP[0]?.slice(0,200) ?? null };
})()`;
const r = await send('Runtime.evaluate', { expression: CHECK, returnByValue: true }, s);
console.log(JSON.stringify({ strategy, ...r.result.value }, null, 2));
await send('Target.closeTarget', { targetId }).catch(() => {});
ws.close();
