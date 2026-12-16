#!/usr/bin/env bash
# commit-corpus.sh "<message>" <path>... — commit and push pipeline output from any workflow,
# safe against concurrent pushers (poll / backfill / index each run in their own concurrency
# group, so every hand-written file has a single writer). On a rebase conflict:
#   - generated files (README.md pages, manifest.jsonl under articles/): either side, the
#     regen below rewrites them from the merged tree
#   - the same article written by two pushers (poll + backfill): upstream's copy (first wins)
#   - append-only files (*.jsonl, *.tsv, latest.log): union of both sides
#   - anything else: fail loudly (a conflict there means two writers — a bug)
# After rebasing, if this commit touches articles/, the corpus indexes are regenerated.
set -euo pipefail
msg="$1"; shift
git config user.name 'scrape-bot'
git config user.email 'scrape-bot@users.noreply.github.com'
git add -- "$@"
if git diff --cached --quiet; then echo 'nothing to commit'; exit 0; fi
git commit -q -m "$msg"
# (no `| head`: with thousands of paths, SIGPIPE + pipefail would abort before the push)
touches_articles=; git diff --quiet HEAD~1 HEAD -- articles || touches_articles=1

resolve_conflicts() {
  local f
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in
      articles/*README.md|articles/*/manifest.jsonl)
        if git checkout --theirs -- "$f" 2>/dev/null; then git add -- "$f"; else git rm -q -- "$f"; fi ;;
      articles/*.md)  # during a rebase --ours is upstream
        if git checkout --ours -- "$f" 2>/dev/null; then git add -- "$f"; else git rm -q -- "$f"; fi ;;
      *.jsonl|*.tsv|*/latest.log)
        # :2: upstream, :3: this run; either may be absent; awk 1 restores a missing newline
        { git show ":2:$f" 2>/dev/null | awk 1 || true; git show ":3:$f" 2>/dev/null | awk 1 || true; } \
          | LC_ALL=C sort -u > "$f.tmp"
        mv "$f.tmp" "$f"; git add -- "$f" ;;
      *) echo "unexpected conflict in $f (two writers?)"; git rebase --abort || true; exit 1 ;;
    esac
  done <<< "$(git diff --name-only --diff-filter=U)"
}

unmerged() { [ -n "$(git diff --name-only --diff-filter=U)" ]; }
rebasing() { [ -d "$(git rev-parse --git-path rebase-merge)" ] || [ -d "$(git rev-parse --git-path rebase-apply)" ]; }
for i in 1 2 3 4 5; do
  git fetch -q origin main || { sleep $((i * 10)); continue; }
  git rebase -q --autostash --empty=drop origin/main || true
  while unmerged; do resolve_conflicts; GIT_EDITOR=true git rebase --continue || true; done
  if rebasing; then git rebase --abort || true; echo "rebase failed (attempt $i)"; sleep $((i * 10)); continue; fi
  if [ -n "$touches_articles" ]; then
    node scripts/rebuild_index.mjs
    git add -A -- articles
    if ! git diff --cached --quiet; then
      if [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ]; then
        git commit -q -m "regen: corpus index"   # never amend someone else's commit
      else
        git commit -q --amend --no-edit --allow-empty
      fi
    fi
  fi
  if git diff --quiet origin/main HEAD; then echo 'nothing to push (already upstream)'; exit 0; fi
  if git push -q origin HEAD:main; then echo "pushed: $msg"; exit 0; fi
  sleep $((i * 10))
done
echo 'push failed after 5 attempts'; exit 1
