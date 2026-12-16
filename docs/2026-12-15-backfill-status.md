> **Historical (2026-12-15).** Superseded: the pipeline now runs from `scripts/` + `lib/` with a site
> profile (`sites/ft/site.mjs`), 4 shards × 4 in flight, 50-minute rounds, the sitemap sweep and the
> `articles/YYYY/MM/DD/` layout. See README.md. Kept for the measurements and decisions.

# 5-year archive backfill — design, status, rate, ETA (2026-12-15)

Goal: all `alphaville` / `unhedged` / `markets` / `equities` articles published
since **2021-12-01**, as readable markdown in `articles/`, fetched entirely on
GitHub Actions (public repo → free minutes; no local machine involved).

## Architecture: three workflows

| Workflow | Role | Trigger | State |
|---|---|---|---|
| `ft-index.yml` | Discovery: pages FT stream sections in a clean Chrome profile (no unlock needed for listings), writes `index/<section>.jsonl` + resumable `index/state.json` | nightly cron `47 3 * * *` + dispatch (`sections`, `since`, `max_pages` inputs) | commits after every run, even partial (`if: always()`) |
| `ft-backfill.yml` | Fetch: N parallel shards; each computes its deterministic slice `fnv1a(slug) % N == shard` from the committed index, fetches bodies (Chrome + CDP header spoof under Xvfb), uploads artifacts; one merge job → single corpus commit | cron `11 */6 * * *` + dispatch (`sections`, `since`, `shards`, `budget_minutes`) | per-shard `state/backfill-shard-N.json`, resume-safe across rounds |
| `ft-poll.yml` | Rolling present: hourly RSS poll → same markdown corpus | cron `23 * * * *` + dispatch | `state/seen.json`, saved per-article |

Design rules: logs carry counts/titles only (repo is public); corpus commits use
push-retry loops; everything resume-safe so dropped scheduled runs (GitHub does
that) cost nothing.

## Status snapshot (05:18 UTC)

Index (denominator) — first crawl still in flight, commits at run end:

| Section | Indexed | Back to |
|---|---|---|
| unhedged | 775 | 2023-11 |
| equities | 675 | 2026-04 |
| alphaville, markets | 0 | not started |

Backfill (numerator): smoke round 10/10 ok, 0 barriers, 0 failures
(`unhedged`, 2 shards × 8-min budget). Corpus: 31 articles (incl. rolling poll).

## Measured rate → ETA

- **~75–90 s/article/lane** (CF challenge solving + hydration polling dominate).
- One round: 8 shards × 320 min ≈ **~2,000 articles**; 4 rounds/day ≈ **~8,000/day**.
- Estimated 5-yr volume: **20–35K articles** (exact count once the index lands).
- **ETA ≈ 1 day index + 4–6 days of rounds ≈ ~1 week.**
- Index is the bottleneck until it completes; early rounds drain the indexed
  backlog then idle until the index grows.

## Speedup options (ranked)

1. **Shards 8 → 20** (free tier = 20 concurrent Linux jobs): ~2.5× → ETA 2–3
   days. One-line change. Watch barrier/failure rates for CF throttling at
   ~1 req/2.5 s aggregate.
2. **Warm-profile cache**: persist Chrome profile via `actions/cache` so
   `cf_clearance` survives across rounds and shards skip re-solving the
   challenge (up to 60 s of the ~80 s/article). Potentially the biggest lever.
3. **Concurrent tabs per runner** (2–3 CDP sessions/Chrome): 2–3×, but
   challenge-solving tabs may interfere — needs a pilot.
4. **Trim fixed waits** (1.5 s sleep, target create/close): ~5–8%, not worth it
   alone.

Known wart: one transient `digest-mismatch` on artifact upload in the smoke
round; both shards still merged. Watch for recurrence.

---

## Update 12:30 UTC — pipeline was stalled; four fixes

Status check found nothing had progressed since the 05:07 smoke round.

| Problem | Evidence | Fix |
|---|---|---|
| **Zero cron runs ever fired** (7.5 h, three workflows) | `gh run list --event schedule` empty | Self-chaining: each workflow re-dispatches itself via `workflow_dispatch` (GITHUB_TOKEN's documented exception). Poll: next run ~60 min after start. Index: while any section incomplete. Backfill: while any shard reports `remaining > 0`. Crons kept as backstops. Kill switch: repo variable `FT_CHAIN=off`. |
| **Index ~40% holes** | ~every other stream page returned 0 items on CI (CF challenge not cleared in loadStream's 40 s); the "two empty pages" stop then fired on transient empties | Empty page → up to 5 retries in fresh tabs; loadStream polls up to ~90 s for teasers. State reset to re-walk all sections (URL dedup makes it safe). Exhaustion now marks the section done (so chains terminate); done sections get a cheap head refresh (pages from 1 until nothing new). |
| **Poll lost 20 fetched articles** | `CONFLICT (content): Merge conflict in articles/README.md` on push | `.github/scripts/commit-corpus.sh`: rebase `-X theirs`, regenerate the index from the merged tree, push-retry ×5. Used by all three workflows. |
| **Archive filed by fetch date** | would put ~30K files in one dir | Articles filed under **publication** date; index split into `articles/README.md` (month table) + `articles/index/YYYY-MM.md`. Existing 30 articles migrated (`scripts/refile_by_pubdate.mjs`). Shards also now resume from committed `state/backfill-shard-*.json`. |

Index at the time (with holes): alphaville 2,726 (→2022-08), equities 3,650
(→2022-02), markets 2,970 (→2026-02, likely a ~200-page pagination cap — may
need date-sliced search for older markets articles), unhedged 1,075 (→2021-10).

## 2026-12-15 update: ~15x faster per article (fresh browser contexts)

Measured (CI logs + local headless Chrome with the Twitterbot header spoof):

- Old path, one shared cookie jar: Cloudflare challenges most navigations
  (~50-60 s, fixed), the post-challenge document is an empty shell that never
  hydrates, and the immediate retry passes in ~4 s. CI: ~100 s wasted attempt 1
  + ~14 s attempt 2 per article (~115 s total; ~75 s/article earlier estimate).
- Only one navigation passes after each challenge. Parallel tabs in one browser
  fight over it (4 tabs: 4/8 articles failed all attempts).
- A clean cookie jar's first navigation is never challenged. So every fetch now
  runs in a throwaway `Target.createBrowserContext` (`freshContext: true`):
  7/7 sequential articles first-try OK in 4-6 s each, full text, not truncated.
- Also: 1 s polling with no wait for the load event; an empty shell gives up
  after 10 s instead of 40 s.

Defaults now: backfill 16 shards (20 concurrent jobs on the free plan; poll +
index use 2), poll `--max 50 --budget-minutes 40`. Index crawl pages also use
fresh contexts (aimed at the ~40% empty/challenged pages seen on CI).
