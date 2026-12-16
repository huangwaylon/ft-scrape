// browser.mjs — launch/attach a Chromium browser over the DevTools protocol (CDP), with
// no npm dependencies (Node >= 22: built-in fetch + WebSocket). No site knowledge.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HERE, sleep } from './util.mjs';

// Browser binary: SCRAPE_BROWSER, else the CI runner's Chrome, else a local Brave/Chrome.
const CANDIDATES = ['/usr/bin/google-chrome',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
const BROWSER_BIN = process.env.SCRAPE_BROWSER ?? CANDIDATES.find((p) => existsSync(p)) ?? CANDIDATES[0];
// Profile per debug port so concurrent tools never share (and lock) one profile.
// CI: a throwaway temp dir. Override with SCRAPE_PROFILE_DIR.
const profileFor = (port) => process.env.SCRAPE_PROFILE_DIR
  ?? (process.env.CI ? mkdtempSync(join(tmpdir(), `scrape-${port}-`)) : join(HERE, '.profiles', String(port)));

async function wsUrl(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`);
  if (!res.ok) throw new Error(`CDP /json/version -> ${res.status}`);
  return (await res.json()).webSocketDebuggerUrl;
}

// Attach to the browser on `port`, launching it first if nothing is listening.
async function ensureBrowser({ port = 9222, headless = false } = {}) {
  try { return await wsUrl(port); } catch { /* not running yet */ }
  const args = [`--remote-debugging-port=${port}`, `--user-data-dir=${profileFor(port)}`, '--no-first-run',
    '--no-default-browser-check', '--disable-session-crashed-bubble', '--restore-last-session=false',
    ...(headless ? ['--headless=new'] : []), 'about:blank'];
  spawn(BROWSER_BIN, args, { detached: true, stdio: 'ignore' }).unref();
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try { return await wsUrl(port); } catch { /* keep waiting */ }
  }
  throw new Error(`browser did not come up on port ${port} within 30s`);
}

// Minimal CDP client over one websocket, with flat session routing.
class CDP {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = [];
    this.closed = false;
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
      // browser died / socket dropped: fail every in-flight call instead of hanging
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
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`)); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      try { this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
      catch (e) { this.pending.delete(id); clearTimeout(timer); reject(e); }
    });
  }
  on(fn) { // returns an unsubscribe
    this.listeners.push(fn);
    return () => { this.listeners = this.listeners.filter((f) => f !== fn); };
  }
  close() { try { this.ws.close(); } catch { /* already closed */ } }
}

// A browser connection shared by concurrent workers. `reconnect(dead)` replaces the
// connection only if `dead` is still the current one, and concurrent callers join one
// reconnect — so one worker's failure never tears down a connection others just got.
export async function openBrowser(opts = {}) {
  const conn = { cdp: null, closed: false };
  let pending = null;
  conn.reconnect = async (dead) => {
    if (conn.cdp && dead && conn.cdp !== dead && !conn.cdp.closed) return conn.cdp;
    pending ??= (async () => {
      conn.cdp?.close();
      const next = new CDP(await ensureBrowser(opts));
      await next.open();
      if (conn.closed) next.close(); // closed while reconnecting: don't keep the process alive
      conn.cdp = next;
      return next;
    })().finally(() => { pending = null; });
    return pending;
  };
  conn.close = () => { conn.closed = true; conn.cdp?.close(); };
  await conn.reconnect();
  return conn;
}

// One cookie jar (browser context) for all attempts at one item. The jar belongs to the
// connection that made it: after another worker replaced the connection, get() makes a
// new one instead of reusing a context that died with the old browser session.
// failed(cdp) reconnects only when that connection is actually closed — a navigation
// error or a slow page must never tear down the connection the other workers share.
export function cookieJar(conn) {
  let ctx = null, owner = null;
  return {
    async get() {
      const cdp = conn.cdp;
      if (!ctx || owner !== cdp) { ctx = await newContext(cdp); owner = cdp; }
      return { cdp, ctx };
    },
    async failed(cdp) {
      if (cdp.closed) { ctx = null; await conn.reconnect(cdp).catch(() => {}); }
    },
    drop() { ctx = null; }, // next get() starts a fresh jar (e.g. after a hung page)
    async dispose() {
      if (ctx && owner && !owner.closed) await disposeContext(owner, ctx);
      ctx = null;
    },
  };
}

// Throwaway browser context = its own cookie jar (incognito-like).
export const newContext = async (cdp) => (await cdp.send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId;
export const disposeContext = (cdp, id) => (id ? cdp.send('Target.disposeBrowserContext', { browserContextId: id }).catch(() => {}) : Promise.resolve());

// Value of a page expression: null while the page is mid-navigation (the call fails), but
// a dead connection throws so the caller's retry can reconnect. 15s cap per evaluate.
export const evalValue = (cdp, s, expression) =>
  cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, s, 15000)
    .then((r) => r.result.value, (e) => { if (cdp.closed) throw e; return null; });

// Run fn(sessionId) in a new tab (in `context` if given), always closing the tab.
// lean: intercept requests and let through only `leanHosts`, never images/fonts/media.
export async function withTab(cdp, { context, leanHosts } = {}, fn) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', ...(context ? { browserContextId: context } : {}) });
  let offLean = null;
  try {
    const s = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    if (leanHosts) offLean = await enableLean(cdp, s, leanHosts);
    await cdp.send('Page.enable', {}, s);
    await cdp.send('Runtime.enable', {}, s);
    return await fn(s);
  } finally {
    offLean?.();
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

const LEAN_BLOCK_TYPES = new Set(['Image', 'Font', 'Media']);
export function leanAllows(url, resourceType, hosts) {
  if (LEAN_BLOCK_TYPES.has(resourceType)) return false;
  let u;
  try { u = new URL(url); } catch { return true; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return true; // data:, blob: never hit the network
  return hosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
}
async function enableLean(cdp, s, hosts) {
  const off = cdp.on((m) => {
    if (m.method !== 'Fetch.requestPaused' || m.sessionId !== s) return;
    const { requestId, request, resourceType } = m.params;
    (leanAllows(request.url, resourceType, hosts)
      ? cdp.send('Fetch.continueRequest', { requestId }, s)
      : cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, s)
    ).catch(() => {}); // tab may be closing
  });
  try { await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, s); }
  catch (e) { off(); throw e; }
  return off;
}
