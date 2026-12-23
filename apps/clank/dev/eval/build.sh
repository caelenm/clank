#!/bin/sh
# Builds the patched OpenCode CLI of one Clank version as a single Linux binary for the eval.
#
#   build.sh <git ref | .> <output file>      "." is the working tree
set -eu
ref=$1
out=$2
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../../.." && pwd)
mkdir -p "$(dirname "$out")"
if [ "$ref" = . ]; then
  context="$root/apps/clank"
else
  context=$(mktemp -d)
  trap 'rm -rf "$context"' EXIT
  git -C "$root" archive "$ref" apps/clank | tar -x -C "$context" --strip-components=2
fi
image=$(docker build --quiet --target upstream "$context")
version=$(sed -n 's/^tag=v//p' "$context/UPSTREAM")
# --baseline would add a build for CPUs without AVX2; the eval runs on one machine, so one is enough.
# The folder is set inside the container's shell: Git Bash would rewrite it as a Windows path.
id=$(docker create -e "OPENCODE_VERSION=$version" -e OPENCODE_CHANNEL=latest "$image" \
  sh -c "cd /src/opencode/packages/cli && exec bun run script/build.ts --single --skip-install --skip-web-ui")
if ! docker start -a "$id" >"$out.log" 2>&1; then
  docker rm "$id" >/dev/null
  tail -n 40 "$out.log" >&2
  exit 1
fi
mkdir -p "$out.dir"
MSYS_NO_PATHCONV=1 docker cp "$id:/src/opencode/packages/cli/dist/." "$out.dir" >/dev/null
docker rm "$id" >/dev/null
mv "$(find "$out.dir" -path '*/bin/opencode' -type f | head -n 1)" "$out"
rm -rf "$out.dir" "$out.log"
chmod 0755 "$out"
echo "$out"
