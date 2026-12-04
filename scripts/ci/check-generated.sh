#!/bin/sh
# Regenerates the deterministic documents with the offline mock provider and fails if the
# committed copies in docs/ differ from the regenerated ones. Never commits or pushes.
#
#   npm run ci:generated      (from the project root)
#
# Needs a git work tree (it compares against HEAD/index). The data/ directory written by the demo
# is git-ignored, so it is not part of the comparison.
set -eu

cd "$(dirname "$0")/../.."

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "check-generated: not inside a git work tree; nothing to compare against." >&2
  exit 2
fi

# Never let a developer key or provider leak into a reproducibility run.
LLM_PROVIDER=mock
OPENAI_API_KEY=
export LLM_PROVIDER OPENAI_API_KEY

log=$(mktemp)
trap 'rm -f "$log"' EXIT

for script in benchmark eval demo charts; do
  echo "==> npm run $script"
  if ! npm run --silent "$script" >"$log" 2>&1; then
    cat "$log" >&2
    echo "check-generated: npm run $script failed." >&2
    exit 1
  fi
done

fail=0

if ! git diff --quiet -- docs/; then
  echo "check-generated: regenerated files differ from the committed ones:" >&2
  git diff --name-only -- docs/ | sed 's/^/  modified  /' >&2
  git diff --stat -- docs/ >&2
  fail=1
fi

# Untracked files that are not git-ignored (a new generated document nobody committed).
untracked=$(git ls-files --others --exclude-standard)
if [ -n "$untracked" ]; then
  echo "check-generated: untracked files appeared after regeneration:" >&2
  printf '%s\n' "$untracked" | sed 's/^/  untracked  /' >&2
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  echo "Regenerate locally (npm run benchmark && npm run eval && npm run demo && npm run charts) and commit the result." >&2
  exit 1
fi

echo "check-generated: OK (docs/ matches the regenerated output, no stray files)."
