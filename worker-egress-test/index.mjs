// FT egress test: does FT's Cloudflare managed challenge block requests
// arriving from Cloudflare's own Worker egress IPs?
//
// GET /            -> RSS check only (baseline: should always work)
// GET /?url=<ft article URL> -> also fetch the article with the winning
//                     Twitterbot header set and report whether we got the
//                     challenge page or the real article.
export default {
  async fetch(request) {
    const reqUrl = new URL(request.url);

    // /echo — return the request headers as the server saw them (used to
    // verify what a browser/extension actually sent).
    if (reqUrl.pathname === '/echo') {
      const headers = {};
      for (const [k, v] of request.headers) headers[k] = v;
      return Response.json({ headers });
    }

    const target = reqUrl.searchParams.get('url');

    const results = {};

    // Baseline: RSS feeds were plain-curl fetchable from residential.
    const rss = await fetch('https://www.ft.com/rss/home');
    const rssBody = await rss.text();
    results.rss = {
      status: rss.status,
      bytes: rssBody.length,
      challenged: rssBody.includes('_cf_chl_opt'),
      hasItems: rssBody.includes('<item>'),
    };

    if (target) {
      const r = await fetch(target, {
        headers: {
          'User-Agent': 'Twitterbot/1.0',
          'Referer': 'https://twitter.com',
          'Cookie': 'FTCookieConsentGDPR=true',
        },
        redirect: 'follow',
      });
      const body = await r.text();
      results.article = {
        url: target,
        status: r.status,
        bytes: body.length,
        challenged: body.includes('_cf_chl_opt') || body.includes('Security verification'),
        hasJsonLd: body.includes('application/ld+json'),
        hasWordCount: body.includes('wordCount'),
        hasArticleTag: body.includes('<article'),
      };
    }

    return Response.json(results, null, 2);
  },
};
