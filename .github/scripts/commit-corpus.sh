#!/usr/bin/env bash
# commit-corpus.sh "<message>" <path>... — commit and push corpus changes from
# any workflow, safe against concurrent pushers (poll / backfill / index).
# Article files have unique names, so the only contended files are generated
# (articles/README.md, articles/index/*) or single-writer state files: rebase
# with -X theirs (this run's side wins), then regenerate the index from the
# merged tree so it is always complete.
set -euo pipefail
msg="$1"; shift
git config user.name 'ft-scrape-bot'
git config user.email 'ft-scrape-bot@users.noreply.github.com'
git add -- "$@"
if git diff --cached --quiet; then echo 'nothing to commit'; exit 0; fi
git commit -q -m "$msg"
for i in 1 2 3 4 5; do
  git fetch -q origin main
  if ! git rebase -q -X theirs origin/main; then
    git rebase --abort || true
    echo "rebase failed (attempt $i)"; sleep $((i * 10)); continue
  fi
  node --input-type=module -e "import { rebuildIndex } from './md.mjs'; rebuildIndex('articles')"
  git add articles/README.md articles/index
  git diff --cached --quiet || git commit -q --amend --no-edit
  if git push -q origin HEAD:main; then echo "pushed: $msg"; exit 0; fi
  sleep $((i * 10))
done
echo 'push failed after 5 attempts'; exit 1
