#!/bin/sh
# Moves clank to another opencode release:
#   apps/clank/dev/update-upstream.sh v2.5.0
# Clones the tag, checks that every patch in patches/ still applies (3-way if needed, leaving
# conflicts in the scratch checkout for you to resolve and re-export), and rewrites UPSTREAM.
# Then: dev/sync-store.sh, dev/build-local.sh, dev/test-stack.sh up, and the tests in tests/
# (the contract test catches UI calls the new release dropped).
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
tag=${1:?usage: update-upstream.sh <tag>}
repo=$(sed -n 's/^repo=//p' "$ROOT/UPSTREAM")
work=$(mktemp -d)
echo "cloning $repo $tag into $work"
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$tag" "$repo" "$work/opencode"
commit=$(git -C "$work/opencode" rev-parse HEAD)
for p in "$ROOT"/patches/*.patch; do
  if git -C "$work/opencode" apply --check "$p" 2>/dev/null; then
    git -C "$work/opencode" apply "$p"
    echo "  applies: $(basename "$p")"
  else
    echo "  CONFLICT: $(basename "$p"); trying a 3-way apply in $work/opencode" >&2
    git -C "$work/opencode" apply --3way "$p" || true
    echo "Resolve it there, regenerate the client if needed (cd packages/client && bun run generate)," >&2
    echo "then export with: git -C $work/opencode diff > $p" >&2
    exit 1
  fi
done
sed -i.bak -e "s/^tag=.*/tag=$tag/" -e "s/^commit=.*/commit=$commit/" "$ROOT/UPSTREAM" && rm -f "$ROOT/UPSTREAM.bak"
echo "UPSTREAM now $tag ($commit). Patched checkout for inspection: $work/opencode"
