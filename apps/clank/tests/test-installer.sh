#!/usr/bin/env bash
# Exercise the Docker host launcher with no registry, Docker daemon or credentials.
set -euo pipefail
base=$(cd "$(dirname "$0")/../../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
mkdir -p "host ü/docker" "host ü/apps/clank" bin
cp "$base/docker/clank.sh" "$base/docker/VERSION" "host ü/docker/"
touch "host ü/apps/clank/Dockerfile"
export PATH="$tmp/bin:$PATH" LOG="$tmp/calls"
cat >bin/docker <<'MOCK'
#!/bin/sh
echo "$*" >> "$LOG"
case "$*" in
  "cp clank-gateway:/state/install-documents -") test "${DOCS:-0}" = 1 ;;
  "cp clank-gateway:/state/install-voice -") test "${VOICE:-0}" = 1 ;;
  "image inspect --format "*)
    for ref do :; done
    echo "${ref%:*}@sha256:${HASH:-$(printf '%064d' 1)}" ;;
  "buildx imagetools inspect "*) printf 'Digest: sha256:%064d\n' 1 ;;
  "compose "*" up -d --remove-orphans") if [ "${FAIL_NEW:-0}" = 1 ] && grep -q '^CLANK_VERSION=9.9.9' .env; then exit 1; fi ;;
  "image inspect "*) test "${CACHED:-0}" = 1 ;;
  "compose "*" pull") exit 1 ;;
  "exec clank-gateway node "*) echo test-token ;;
esac
MOCK
printf '#!/bin/sh\nexit 0\n' >bin/sleep
cp bin/sleep bin/curl
chmod +x bin/*
cd "host ü/docker"
unset COMPOSE_PROFILES CLANK_BUILD_FROM_SOURCE CLANK_ROLLBACK
if bash clank.sh >log 2>&1; then exit 1; fi
grep -q CLANK_BUILD_FROM_SOURCE log
test "$(grep -c ' pull$' "$LOG")" = 3
! grep -q '^build ' "$LOG"
CLANK_BUILD_FROM_SOURCE=1 bash clank.sh >/dev/null
test "$(grep -c '^build ' "$LOG")" = 3
grep -q '^COMPOSE_PROFILES=core$' .env
! grep -q clank-speech "$LOG"
grep -q CLANK_SERVER_IMAGE=server-core .env
CACHED=1 DOCS=1 VOICE=1 bash clank.sh >/dev/null
grep -q '^COMPOSE_PROFILES=voice$' .env
grep -q '^CLANK_SERVER_IMAGE=server$' .env
# Simulate upgrading a pre-profile installation.
sed -i '/^COMPOSE_PROFILES=/d' .env
CLANK_BUILD_FROM_SOURCE=1 bash clank.sh >/dev/null
grep -q '^COMPOSE_PROFILES=voice$' .env
test "$(grep -c '^build ' "$LOG")" = 7
grep -q 'build --target speech' "$LOG"
CACHED=1 bash clank.sh >/dev/null
grep -q CLANK_HEALTHY_VERSION .env
if CACHED=1 HASH=wrong bash clank.sh >/dev/null 2>&1; then exit 1; fi
old=$(cat VERSION)
echo 9.9.9 > VERSION
if bash clank.sh >/dev/null 2>&1; then exit 1; fi
grep -Fq "CLANK_PREVIOUS_VERSION=$old" .env
CACHED=1 FAIL_NEW=1 bash clank.sh >log
grep -q 'Restoring' log
grep -Fq "CLANK_VERSION=$old" .env
CACHED=1 CLANK_ROLLBACK=1 bash clank.sh >/dev/null
grep -Fq "CLANK_VERSION=$old" .env
echo "Installer retries, explicit builds, cached start and rollback passed"
