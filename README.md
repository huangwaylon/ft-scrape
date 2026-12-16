# scrape

Archive a news site's articles as markdown, fetched through a real browser over the Chrome
DevTools Protocol (Node >= 22, no npm dependencies) and run entirely on GitHub Actions.
Everything site-specific lives in one profile, `sites/<name>/site.mjs`, selected with
`SITE=<name>` (default `ft`, the Financial Times). Findings for the FT profile are in
[`docs/`](docs/) — start with [`docs/2026-12-14-findings.md`](docs/2026-12-14-findings.md).

## Layout

| Path | What |
|---|---|
| `sites/<name>/site.mjs` | site profile: URLs, id pattern, RSS feeds, sitemaps, listing selectors, unlock headers, extraction rules, lean hosts, sections |
| `lib/browser.mjs` | browser launch, minimal CDP client, shared connection, tabs, lean request interception |
| `lib/page.mjs` | article fetch + extraction (with retry), listing page loader |
| `lib/corpus.mjs` | markdown rendering, `articles/YYYY/MM/DD/<id>.md` layout, generated READMEs + manifests |
| `lib/state.mjs` | backfill shard slicing and state (append-only TSV) |
| `lib/site.mjs`, `lib/util.mjs` | profile loader; CLI flags, atomic writes, retry lives |
| `scripts/poll.mjs` | RSS poll → new articles |
| `scripts/index_crawl.mjs` | crawl section listings → `index/<section>.jsonl` |
| `scripts/sitemap_index.mjs` | archive sitemaps → `index/sitemap/YYYY-MM.txt` (sweep candidates) |
| `scripts/backfill_shard.mjs` | fetch one shard: listing items, then the sitemap sweep |
| `scripts/merge_shard_state.mjs`, `scripts/rebuild_index.mjs` | merge-job helpers |
| `scripts/fetch_urls.mjs` | dev tool: fetch given URLs |
| `articles/` | the corpus; see `articles/README.md` for the schema and filtering |
| `index/`, `state/` | listing index + sitemap candidates; poll (`seen.json`) and backfill (`shard-<k>.tsv`) state |

## How it works

- **Fetching**: each article loads in a throwaway browser context (its own cookie jar) with the
  profile's unlock headers. If the CDN bot challenge appears, the load is abandoned after 1 s and
  retried in the same jar, which passes. Tabs are "lean": only the profile's hosts load, no
  images/fonts/media. Up to 4 articles in flight per runner (the per-IP ceiling on CI).
- **Discovery**: RSS (new articles), section listings (paginated, capped by the site), and the
  monthly archive sitemaps (every article; the sweep keeps all of them — filter later via the
  `sections` / `tags` / `source` frontmatter or the per-month `manifest.jsonl`).
- **Workflows** (`.github/workflows/`): `poll` (hourly), `index` (listings + sitemaps, nightly),
  `backfill` (4 shards, 50-minute rounds, self-chaining), `test` (on code pushes), `smoke`
  (manual end-to-end check). Repo variables: `SITE` (default `ft`), `SCRAPE_CHAIN=off` stops
  the self-chaining. Logs carry counts and titles only (the repo is public).

## Usage

```sh
node --test test/*.test.mjs                           # tests
node scripts/fetch_urls.mjs <url> [url...] --out out  # fetch specific articles
node scripts/poll.mjs --dry-run                       # what the poll would fetch
SITE=ft node scripts/index_crawl.mjs --sections lex --max-pages 2
```

Env: `SCRAPE_BROWSER` (browser binary; default: CI Chrome, else local Brave/Chrome),
`SCRAPE_PROFILE_DIR` (default: a per-port profile under `.profiles/`, a temp dir on CI).

## Adding a site

Copy `sites/ft/site.mjs` to `sites/<name>/site.mjs`, fill in its fields (set `dataRoot`, e.g.
`data/<name>`, so its corpus and state live apart), and set the `SITE` repo variable (or run
with `SITE=<name>`).
