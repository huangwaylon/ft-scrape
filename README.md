# ft-scrape

Programmatic FT.com article fetching for periodic polling + content analysis.

Findings and research notes live in [`docs/`](docs/) — start with
[`docs/2026-12-14-findings.md`](docs/2026-12-14-findings.md) for what was
learned about FT's access-control layers and the working unlock.

## How it works

FT bot-walls plain HTTP clients ("Security verification" JS/TLS challenge), so
article HTML is fetched through a real **Brave** instance driven over the
**Chrome DevTools Protocol (CDP)** — no Puppeteer/Playwright, just Node >= 22's
built-in `fetch` + `WebSocket`.

The Brave instance runs with a dedicated profile (`brave-profile/`) and an
extension variant in `extension-ft-login/` (derived from
[free-ft](https://github.com/arkadiyt/free-ft), `~/Documents/other/ft/`).
Discovery is via FT's public RSS feeds (`https://www.ft.com/rss/<section>`),
which plain curl can fetch.

## Files

- `ft_lib.mjs` — shared lib: Brave launcher, minimal CDP client, article extractor
- `cdp_ft.mjs` — CLI: fetch one or more article URLs to JSON
- `poll.mjs` — RSS poller: diff feeds against `state/seen.json`, fetch new articles
- `test_strategy.mjs` — experiment with header strategies (googlebot/facebook/…) on a URL
- `debug_page.mjs` — dump page structure for a URL (selector diagnostics)
- `articles/YYYY/MM/DD/<uuid>.md` — the corpus, filed by publication date (UTC); `README.md` at every level and `articles/YYYY/MM/manifest.jsonl` (one line per article) are generated — see `articles/README.md` for the schema and filtering
- `articles/latest.log` — one summary line per poll run
- `state/seen.json` — dedupe store (uuid → first-seen metadata)

## Tests

```sh
node --test test/*.test.mjs   # pure helpers + commit-corpus.sh against temp git repos
```

## Usage

```sh
# fetch specific articles
node cdp_ft.mjs "https://www.ft.com/content/<uuid>" --out out

# poll all default feeds (home,world,companies,technology,markets,opinion,lex)
node poll.mjs

# poll a subset, cap fetches, dry run
node poll.mjs --feeds home,technology --max 5 --dry-run
```

`poll.mjs` is safe to run repeatedly: only unseen article UUIDs are fetched.
A launchd/cron entry every 30–60 min covers a news cycle.

## Extracted fields

`url, title, description, published, modified, jsonld{type,headline,datePublished,wordCount},
paragraphCount, body, barrier, fetchedAt, rss{feed,title,pubDate}`

## Unlock strategy (tested 2026-12-14, see test/ua-matrix.jsonl)

The `extension-ft-login/` variant rewrites every `main_frame` request to
`*.ft.com` with:

- `User-Agent: Twitterbot/1.0`
- `Referer: https://twitter.com`
- `Cookie: ...; FTCookieConsentGDPR=true` (appended)

This unlocks **100% of tested articles** (12/12 from the daily RSS batch),
including the ~35% behind the registration wall that the original
LinkedIn-referer extension could not lift. FT serves full article bodies to
what looks like Twitter's link-preview crawler arriving from twitter.com.
No account needed. Ablation: UA + referer are both required; the
`FTAllocation` null cookie and the consent cookie are not (consent cookie kept
to skip the GDPR interstitial).

Not working (verified): Googlebot/Bingbot/ia_archiver UAs (Cloudflare managed
challenge never clears), all other social-crawler UAs alone, referer-only
tricks, `?syn-` tokens, r.jina.ai, Wayback (archives the paywalled version).

Architecture note: FT.com is Cloudflare-fronted. The "Security verification"
page is a CF managed challenge solved in-page via JS (the real article is then
swapped into the same document). So a JS-less HTTP client gets the challenge
page, never the article — the browser is load-bearing regardless of headers.
