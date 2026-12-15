#!/usr/bin/env node
// test_raw_html.mjs — is the article body present in the RAW HTML response (pre-JS),
// when fetched with the Twitterbot strategy? Decides whether a Cloudflare Worker
// (no JS execution) can extract the body with HTMLRewriter/regex alone.
const url = process.argv[2] ?? 'https://www.ft.com/content/57b389d7-7037-46c9-9c7d-f4fc1eeed99e';
const PORT = 9223; // ua-test Brave instance (no extension)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ws = new WebSocket((await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()).webSocketDebuggerUrl);
let nextId = 1;
const pending = new Map();
const events = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  } else if (msg.method) events.push(msg);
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
await send('Emulation.setUserAgentOverride', { userAgent: 'Twitterbot/1.0' }, s);
await send('Network.setExtraHTTPHeaders', { headers: { Referer: 'https://twitter.com', Cookie: 'FTCookieConsentGDPR=true' } }, s);
await send('Page.navigate', { url }, s);
await sleep(20000); // let challenge clear + doc settle

// pull the exact raw document the renderer received (pre-JS), straight from its cache
const { frameTree } = await send('Page.getResourceTree', {}, s);
const frame = frameTree.frame;
const loc = await send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, s);
const finalUrl = loc.result.value;
const res = await send('Page.getResourceContent', { frameId: frame.id, url: finalUrl }, s);
const base64 = res.base64Encoded ? Buffer.from(res.content, 'base64').toString('utf8') : res.content;
const status = 200;

const paraMatches = base64.match(/<p[ >][\s\S]*?<\/p>/g) ?? [];
const longParas = paraMatches.filter((p) => p.replace(/<[^>]+>/g, '').trim().length > 80);
console.log(JSON.stringify({
  finalUrl,
  status,
  htmlBytes: base64.length,
  rawHasArticleBody: /article-body|n-content-body/.test(base64),
  rawLongParagraphs: longParas.length,
  rawBodyChars: longParas.map((p) => p.replace(/<[^>]+>/g, '').trim()).join(' ').length,
  sample: longParas[0]?.replace(/<[^>]+>/g, '').trim().slice(0, 140) ?? null,
  titleInRaw: base64.match(/<title>([^<]*)</)?.[1] ?? null,
}, null, 2));
await send('Target.closeTarget', { targetId }).catch(() => {});
ws.close();
