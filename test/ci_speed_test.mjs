#!/usr/bin/env node
// ci_speed_test.mjs — where do the ~46s of a Cloudflare challenge go on CI, and
// does per-runner concurrency (separate cookie jars) multiply throughput?
// Logs request URLs (path only, no query), timings and counts — never article text.
//
//   node test/ci_speed_test.mjs trace [N]            network trace of N articles' challenged attempt
//   node test/ci_speed_test.mjs parallel <K> [N]     N articles, K concurrent workers (contextMode article)
//   node test/ci_speed_test.mjs block <pattern,...> [N]  like trace but Network.setBlockedURLs(patterns)
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { articleStatus, CDP, ensureBrave, fetchArticle, fetchArticleWithRetry, HERE, newContext, disposeContext, sleep } from '../ft_lib.mjs';

const [what, a1, a2] = process.argv.slice(2);
const headerMode = process.env.HEADER_MODE ?? 'extra';
const challengeBailMs = process.env.CHALLENGE_BAIL_MS ? Number(process.env.CHALLENGE_BAIL_MS) : null;
console.log(`bail=${challengeBailMs} headerMode=${headerMode} extension=${process.env.FT_NO_EXTENSION === '1' ? 'off' : 'on'}`);
const cdp = new CDP(await ensureBrave({ port: 9222 }));
await cdp.open();

// failed slugs from committed state: an offset per mode so jobs don't share articles
function slugs(n, offset) {
  return readdirSync(join(HERE, 'state')).filter((f) => /^backfill-shard-\d+\.json$/.test(f))
    .flatMap((f) => Object.entries(JSON.parse(readFileSync(join(HERE, 'state', f), 'utf8'))))
    .filter(([, v]) => v.status === 'failed').map(([s]) => s).sort().slice(offset, offset + n);
}
const short = (u) => { try { const x = new URL(u); return (x.host + x.pathname).slice(0, 90); } catch { return String(u).slice(0, 90); } };

async function traced(slug, blocked) {
  const reqs = new Map(); const navs = []; let t0 = null;
  const off = cdp.on((m) => {
    const p = m.params ?? {};
    const now = p.timestamp ?? p.wallTime;
    if (m.method === 'Network.requestWillBeSent') {
      t0 ??= p.timestamp;
      reqs.set(p.requestId + ':' + (p.redirectResponse ? reqs.size : ''), { url: p.request.url, type: p.type, start: p.timestamp, end: null, status: null, err: null, id: p.requestId });
    } else if (m.method === 'Network.responseReceived') {
      for (const r of reqs.values()) if (r.id === p.requestId && r.status === null) r.status = p.response.status;
    } else if (m.method === 'Network.loadingFinished' || m.method === 'Network.loadingFailed') {
      for (const r of reqs.values()) if (r.id === p.requestId && r.end === null) { r.end = now; r.err = p.errorText ?? null; }
    } else if (m.method === 'Page.frameNavigated' && !p.frame.parentId) {
      navs.push(p.frame.url);
    } else if (m.method === 'Page.lifecycleEvent' && t0) {
      // ignore
    }
  });
  const ctx = await newContext(cdp);
  try {
    // attempt 1 (the challenged one), traced; blocking happens via a pre-created tab hook below
    const res = await fetchArticle(cdp, `https://www.ft.com/content/${slug}`, { spoofHeaders: true, browserContextId: ctx, blockedUrls: blocked, headerMode });
    const tEnd = Math.max(...[...reqs.values()].map((r) => r.end ?? r.start));
    console.log(`TRACE ${slug} total=${(res.timing.totalMs / 1000).toFixed(1)}s ready=${res.timing.readyMs} challenge=${res.challengeSeen} paras=${res.article?.paragraphCount ?? 0} requests=${reqs.size} navs=${navs.map(short).join(' > ')}`);
    const rows = [...reqs.values()].map((r) => ({ ...r, s: r.start - t0, d: (r.end ?? tEnd) - r.start }));
    rows.sort((x, y) => x.s - y.s);
    for (const r of rows) {
      if (r.d > 2 || /challenge|cdn-cgi|turnstile|cloudflare/i.test(r.url) || r.type === 'Document' || r.err || r.end === null)
        console.log(`  +${r.s.toFixed(1)}s ${r.d.toFixed(1)}s ${r.type} ${r.status ?? '-'}${r.err ? ' ERR ' + r.err : ''}${r.end === null ? ' PENDING' : ''} ${short(r.url)}`);
    }
    // gaps: periods > 3s with no request starting
    const starts = rows.map((r) => r.s);
    for (let i = 1; i < starts.length; i++) if (starts[i] - starts[i - 1] > 3) console.log(`  GAP ${starts[i - 1].toFixed(1)}s -> ${starts[i].toFixed(1)}s (no new requests)`);
    // the retry, untraced, to confirm the jar passes
    const r2 = await fetchArticle(cdp, `https://www.ft.com/content/${slug}`, { spoofHeaders: true, browserContextId: ctx, headerMode });
    console.log(`  retry: ${(r2.timing.totalMs / 1000).toFixed(1)}s paras=${r2.article?.paragraphCount ?? 0} truncated=${r2.article?.truncated} barrier=${r2.article?.barrier} challenge=${r2.challengeSeen}`);
    console.log(`  attempt1: paras=${res.article?.paragraphCount ?? 0} truncated=${res.article?.truncated} barrier=${res.article?.barrier}`);
  } finally { off(); await disposeContext(cdp, ctx); }
}

if (what === 'trace' || what === 'block') {
  const blocked = what === 'block' ? a1.split(',') : undefined;
  const n = Number((what === 'block' ? a2 : a1) ?? 3);
  for (const s of slugs(n, what === 'block' ? 40 : 20)) { await traced(s, blocked); await sleep(1500); }
}

if (what === 'parallel') {
  const K = Number(a1), N = Number(a2 ?? 12);
  const queue = slugs(N, Number(process.env.SLUG_OFFSET ?? 60 + K * 20));
  const t0 = Date.now(); const results = [];
  await Promise.all(Array.from({ length: K }, async (_, w) => {
    await sleep(w * 3000); // stagger starts
    while (queue.length) {
      const slug = queue.shift(); const t = Date.now();
      const res = await fetchArticleWithRetry(cdp, `https://www.ft.com/content/${slug}`, 3, { spoofHeaders: true, contextMode: 'article', headerMode, challengeBailMs });
      const st = articleStatus(res);
      results.push(st);
      if (st === 'ok' && res.article?.truncated) console.log('  TRUNCATED?');
      console.log(`[w${w}] ${st} attempt=${res.attempt ?? '-'} ${((Date.now() - t) / 1000).toFixed(1)}s paras=${res.article?.paragraphCount ?? 0} words~${(res.article?.body ?? '').split(/\s+/).length} decl=${res.article?.jsonld?.wordCount ?? '?'}`);
    }
  }));
  const wall = (Date.now() - t0) / 1000, ok = results.filter((x) => x === 'ok').length;
  console.log(`SUMMARY parallel K=${K} ok=${ok}/${results.length} wall=${Math.round(wall)}s effective=${(wall / Math.max(ok, 1)).toFixed(1)}s/ok-article`);
}
cdp.close();
process.exit(0);
