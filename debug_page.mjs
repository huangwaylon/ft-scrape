#!/usr/bin/env node
// debug_page.mjs <url> — open a page in the running Brave CDP instance and dump structure info.
const url = process.argv[2];
const port = 9222;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const ws = new WebSocket(version.webSocketDebuggerUrl);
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

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId: s } = await send('Target.attachToTarget', { targetId, flatten: true });
await send('Page.enable', {}, s);
await send('Page.navigate', { url }, s);
await sleep(15000); // let challenge clear + hydrate

const DUMP = `(() => {
  const out = { title: document.title, url: location.href, candidates: {}, pCount: document.querySelectorAll('p').length };
  for (const sel of ['[data-component="article-body"]','.article-body','article','main','.n-content-body','[class*="article"]','[class*="body"]']) {
    const el = document.querySelector(sel);
    out.candidates[sel] = el ? { tag: el.tagName, textLen: el.innerText.trim().length, pTags: el.querySelectorAll('p').length } : null;
  }
  const dc = [...document.querySelectorAll('[data-component]')].map((e) => e.getAttribute('data-component'));
  out.dataComponents = [...new Set(dc)];
  out.bodyTextSample = document.body.innerText.trim().slice(0, 600);
  return out;
})()`;
const r = await send('Runtime.evaluate', { expression: DUMP, returnByValue: true }, s);
console.log(JSON.stringify(r.result.value, null, 2));
await send('Target.closeTarget', { targetId }).catch(() => {});
ws.close();
