#!/usr/bin/env bash
# commit-corpus.sh "<message>" <path>... — commit and push corpus changes from
# any workflow, safe against concurrent pushers (poll / backfill / index).
# Article files have unique names, so the only contended files are generated
# (README.md pages and YYYY/MM/manifest.jsonl under articles/), single-writer state files, or
# append-only logs (index/*.jsonl, articles/latest.log): plain rebase, and on
# conflict union-merge the append-only files (concatenate both sides, sort -u)
# so no upstream lines are dropped, take this run's side for everything else,
# then regenerate the index from the merged tree so it is always complete.
set -euo pipefail
msg="$1"; shift
git config user.name 'ft-scrape-bot'
git config user.email 'ft-scrape-bot@users.noreply.github.com'
git add -- "$@"
if git diff --cached --quiet; then echo 'nothing to commit'; exit 0; fi
git commit -q -m "$msg"
for i in 1 2 3 4 5; do
  git fetch -q origin main
  if ! git rebase -q origin/main; then
    # conflict: union-merge append-only files, take this run's side (--theirs
    # during a rebase) for everything else; the index regen below rebuilds the
    # generated files anyway
    while true; do
      unmerged=$(git diff --name-only --diff-filter=U)
      if [ -n "$unmerged" ]; then
        while IFS= read -r f; do
          [ -n "$f" ] || continue
          case "$f" in
            articles/*/manifest.jsonl)
              # generated: take either side, the regen below rewrites it from the tree
              if git checkout --theirs -- "$f" 2>/dev/null; then git add -- "$f"; else git rm -q -- "$f"; fi
              ;;
            *.jsonl|*/latest.log)
              # union of both sides from the index stages (:2: upstream, :3:
              # this run); either may be absent (modify/delete), awk 1 restores
              # a missing trailing newline so lines never fuse
              { git show ":2:$f" 2>/dev/null | awk 1 || true; git show ":3:$f" 2>/dev/null | awk 1 || true; } \
                | LC_ALL=C sort -u > "$f.tmp"
              mv "$f.tmp" "$f"
              git add -- "$f"
              ;;
            *)
              # this run's side; if this run deleted it, keep it deleted
              if git checkout --theirs -- "$f" 2>/dev/null; then git add -- "$f"; else git rm -q -- "$f"; fi
              ;;
          esac
        done <<< "$unmerged"
      fi
      if GIT_EDITOR=true git rebase --continue; then
        break
      fi
      # stopped again: loop for more conflicts, unless it is a real failure
      if [ -z "$(git diff --name-only --diff-filter=U)" ]; then
        git rebase --abort || true
        echo "rebase failed (attempt $i)"; sleep $((i * 10)); continue 2
      fi
    done
  fi
  # regenerate indexes from the merged tree; this also moves any legacy
  # articles/YYYY-MM-DD/ files (from older code) into articles/YYYY/MM/DD/
  node --input-type=module -e "import { rebuildIndex } from './md.mjs'; rebuildIndex('articles')"
  [ -d articles ] && git add -A -- articles
  if ! git diff --cached --quiet; then
    if [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ]; then
      # HEAD == origin/main: amending would rewrite someone else's commit
      git commit -q -m "index: regenerate from corpus"
    else
      # --allow-empty: the regen can revert this run's only change
      git commit -q --amend --no-edit --allow-empty
    fi
  fi
  if git diff --quiet origin/main HEAD; then echo 'nothing to push (already upstream)'; exit 0; fi
  if git push -q origin HEAD:main; then echo "pushed: $msg"; exit 0; fi
  sleep $((i * 10))
done
echo 'push failed after 5 attempts'; exit 1
