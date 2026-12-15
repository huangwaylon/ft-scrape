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
