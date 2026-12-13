#!/usr/bin/env bash
# clank on any Docker host (a home server, a NAS, a VPS). Run it on the server, from this folder or
# anywhere, as a user who can run `docker`:
#
#   ./clank.sh                    set up if needed, download (or build) clank, start it, print a sign-in link
#   ./clank.sh pair [--reset]     a new one-time sign-in link (--reset first signs out every browser)
#   ./clank.sh allow NAME[:PORT]  also serve clank at this name (a Tailscale name, a reverse proxy's domain)
#   ./clank.sh status | logs | stop
#   ./clank.sh update             git pull, then start the new version
#   ./clank.sh uninstall [--remove-data]
#
# Settings live in .env next to this file (readable only by you): the server password, the port,
# and the names clank answers to. Your data is in Docker volumes named clank_*.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$DIR/.env"
VERSION="$(tr -d '[:space:]' < "$DIR/VERSION")"

say() { printf '%s\n' "$*"; }
fail() { printf 'clank: %s\n' "$*" >&2; exit 1; }

env_get() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1
}

env_set() {
  local tmp="$ENV_FILE.tmp.$$"
  (
    umask 077
    if [ -f "$ENV_FILE" ]; then grep -v "^$1=" "$ENV_FILE" || true; fi
    printf '%s=%s\n' "$1" "$2"
  ) > "$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$ENV_FILE"
}

secret() { head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n'; }

# This server's IPv4 addresses, without Docker's own bridges.
addresses() {
  if command -v ip >/dev/null 2>&1; then
    ip -4 -o addr show scope global 2>/dev/null \
      | awk '$2 !~ /^(docker|br-|veth|clank)/ { split($4, a, "/"); print a[1] }'
  elif hostname -I >/dev/null 2>&1; then
    hostname -I | tr ' ' '\n' | grep -E '^[0-9.]+$' | grep -v '^172\.1[7-9]\.' || true
  fi
}

# The names clank answers to: localhost, this server's name and its addresses, all with the port.
default_hosts() {
  local port=$1 h n
  {
    echo localhost 127.0.0.1
    h=$(hostname 2>/dev/null || true)
    if [ -n "$h" ]; then echo "$h"; case $h in *.*) ;; *) echo "$h.local" ;; esac; fi
    addresses
  } | tr ' ' '\n' | grep -v '^$' | awk '!seen[tolower($0)]++' | while read -r n; do printf '%s:%s,' "$n" "$port"; done | sed 's/,$//'
}

setup() {
  command -v docker >/dev/null 2>&1 || fail "Docker isn't installed. Install Docker Engine 28 or newer (https://docs.docker.com/engine/install/), then run this again."
  docker info >/dev/null 2>&1 || fail "Can't use Docker as $(id -un). Add yourself to the docker group (then log in again) or run with sudo."
  docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is needed (the docker compose plugin)."
  [ -f "$ENV_FILE" ] || say "Setting up clank in $DIR/.env"
  if [ -z "$(env_get COMPOSE_PROFILES)" ]; then
    if [ -n "$(env_get CLANK_VERSION)" ]; then env_set COMPOSE_PROFILES voice
    else env_set COMPOSE_PROFILES core; fi
  fi
  [ -n "$(env_get APP_PASSWORD)" ] || env_set APP_PASSWORD "$(secret)"
  [ -n "$(env_get CLANK_PORT)" ] || env_set CLANK_PORT 8517
  [ -n "$(env_get CLANK_BIND)" ] || env_set CLANK_BIND 0.0.0.0
  [ -n "$(env_get CLANK_ALLOWED_HOSTS)" ] || env_set CLANK_ALLOWED_HOSTS "$(default_hosts "$(env_get CLANK_PORT)")"
  [ -n "$(env_get TZ)" ] || env_set TZ "$(cat /etc/timezone 2>/dev/null || echo UTC)"
  [ "$(env_get CLANK_VERSION)" = "$VERSION" ] || env_set CLANK_VERSION "$VERSION"
}

registry() { local r; r=$(env_get CLANK_REGISTRY); printf '%s' "${r:-ghcr.io/caelenm}"; }

compose() {
  local files=(-f "$DIR/docker-compose.yml")
  if docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q nvidia; then files+=(-f "$DIR/docker-compose.gpu.yml"); fi
  docker compose -p clank --project-directory "$DIR" --env-file "$ENV_FILE" "${files[@]}" "$@"
}

images_present() {
  local t reg; reg=$(registry)
  for t in $TARGETS; do docker image inspect "$reg/clank-$t:$VERSION" >/dev/null 2>&1 || return 1; done
}

# When the images can't be downloaded (a version not published yet, no access to GHCR): build them
# here from apps/clank in this copy of the repository.
build_images() {
  local context="$DIR/../apps/clank" t reg; reg=$(registry)
  [ -f "$context/Dockerfile" ] || fail "Couldn't download clank $VERSION, and there's no source to build it from ($context)."
  say "Building clank $VERSION here instead (first time only, 20-40 minutes)..."
  for t in $TARGETS; do docker build --target "$t" -t "$reg/clank-$t:$VERSION" "$context"; done
}

pair() {
  local reset=${1:-} token host port
  docker inspect clank-gateway >/dev/null 2>&1 || fail "clank isn't running. Start it with ./clank.sh"
  if [ "$reset" = --reset ]; then token=$(docker exec clank-gateway node /app/pair.mjs --reset); else token=$(docker exec clank-gateway node /app/pair.mjs); fi
  port=$(env_get CLANK_PORT)
  say ""
  say "Open one of these in your browser within a minute to sign in (it works once):"
  IFS=, read -ra hosts <<< "$(env_get CLANK_ALLOWED_HOSTS)"
  for host in "${hosts[@]}"; do
    case $host in localhost:*|127.0.0.1:*) continue ;; esac
    case $host in *:*) say "  http://$host/clank/pair#t=$token" ;; *) say "  https://$host/clank/pair#t=$token" ;; esac
  done
  say "  (on the server itself: http://localhost:$port/clank/pair#t=$token)"
  say "Run ./clank.sh pair again for a new link, on another device or when this one expires."
}

# Compare the local repository digest with the registry's multi-arch index.
# Pin successful checks per version so offline restarts need no registry.
verify_images() {
  local target reg name key pin digest refs
  reg=$(registry)
  for target in $TARGETS; do
    name="$reg/clank-$target"
    key="CLANK_PIN_${target//-/_}_${VERSION//./_}"
    pin=$(env_get "$key")
    refs=$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$name:$VERSION") || return 1
    if [ -z "$refs" ] && [ "${CLANK_BUILD_FROM_SOURCE:-0}" = 1 ]; then continue; fi
    if [ -z "$pin" ]; then
      digest=$(docker buildx imagetools inspect "$name:$VERSION" 2>/dev/null | awk '$1=="Digest:" && !seen++ {print $2}') || return 1
      [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
      pin="$name@$digest"
    fi
    printf '%s\n' "$refs" | grep -Fxq "$pin" || return 1
    [ "$(env_get "$key")" = "$pin" ] || env_set "$key" "$pin"
  done
}

recover_start() {
  local healthy
  healthy=$(env_get CLANK_HEALTHY_VERSION)
  if [ "${CLANK_ROLLBACK:-0}" != 1 ] && [ -n "$healthy" ] && [ "$healthy" != "$VERSION" ] &&
      [ "$healthy" = "$(env_get CLANK_PREVIOUS_VERSION)" ]; then
    say "Startup failed for $VERSION. Restoring the last healthy release $healthy."
    CLANK_ROLLBACK=1 up
    return
  fi
  fail "$1"
}

up() {
  local previous
  previous=$(env_get CLANK_VERSION)
  local profiles
  profiles=${COMPOSE_PROFILES:-$(env_get COMPOSE_PROFILES)}
  if [ -z "$profiles" ] && [ -n "$previous" ]; then profiles=voice; fi
  if [ "$profiles" = core ] && [ -n "$previous" ] && [ "${CLANK_ROLLBACK:-0}" != 1 ] &&
    docker cp clank-gateway:/state/install-voice - >/dev/null 2>&1; then
    profiles=voice
    env_set COMPOSE_PROFILES voice
  fi
  local server_image
  server_image=$(env_get CLANK_SERVER_IMAGE)
  if [ -z "$server_image" ]; then
    if [ -z "$previous" ]; then server_image=server-core; else server_image=server; fi
    env_set CLANK_SERVER_IMAGE "$server_image"
  fi
  if [ "$server_image" = server-core ] && [ "${CLANK_ROLLBACK:-0}" != 1 ] &&
    docker cp clank-gateway:/state/install-documents - >/dev/null 2>&1; then
    server_image=server
    env_set CLANK_SERVER_IMAGE server
  fi
  case ",$profiles," in
    *,voice,*|*,\*,*) TARGETS="$server_image gateway egress speech" ;;
    *) TARGETS="$server_image gateway egress" ;;
  esac
  if [ "${CLANK_ROLLBACK:-0}" = 1 ]; then
    VERSION=$(env_get CLANK_PREVIOUS_VERSION)
    [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "No previous version recorded."
    images_present || fail "Previous images are no longer cached."
    say "Using the previous release $VERSION"
  elif [ -n "$previous" ] && [ "$previous" != "$VERSION" ] && [ "$previous" = "$(env_get CLANK_HEALTHY_VERSION)" ]; then
    env_set CLANK_PREVIOUS_VERSION "$previous"
  fi
  setup
  if ! images_present; then
    say "Downloading clank $VERSION (a few GB, first time only)..."
    for attempt in 1 2 3; do
      say "Downloading clank $VERSION (attempt $attempt of 3)"
      compose pull || true
      images_present && break
      [ "$attempt" = 3 ] || sleep 2
    done
    if ! images_present; then
      [ "${CLANK_BUILD_FROM_SOURCE:-0}" = 1 ] || fail "Images unavailable for $VERSION. Check registry access and disk space, then retry. Set CLANK_BUILD_FROM_SOURCE=1 to opt into a 20-40 minute build."
      build_images
    fi
  fi
  verify_images || { recover_start "Image digest verification failed. Check registry access and Docker Buildx."; return; }
  if ! compose up -d --remove-orphans; then recover_start "Could not start clank."; return; fi
  if command -v curl >/dev/null; then
    curl -fsS --retry 20 --retry-connrefused --retry-delay 2 -m 3 -o /dev/null "http://127.0.0.1:$(env_get CLANK_PORT)/manifest.webmanifest" ||
      { recover_start "Gateway did not become healthy."; return; }
  else
    local ready=0
    for attempt in {1..45}; do
      if docker exec clank-gateway node -e 'require("http").get({host:"127.0.0.1",port:8080,path:"/manifest.webmanifest",headers:{Host:"localhost:"+process.argv[1]},timeout:3000},r=>process.exit(r.statusCode===200?0:1)).on("timeout",()=>process.exit(1)).on("error",()=>process.exit(1))' "$(env_get CLANK_PORT)"; then ready=1; break; fi
      sleep 1
    done
    [ "$ready" = 1 ] || { recover_start "Gateway did not become healthy."; return; }
  fi
  env_set CLANK_HEALTHY_VERSION "$VERSION"
  say "clank $VERSION is running on port $(env_get CLANK_PORT)."
  # The gateway takes a moment to write its state folder.
  local i; for i in 1 2 3 4 5 6 7 8 9 10; do docker exec clank-gateway true >/dev/null 2>&1 && break; sleep 1; done
  pair
}

allow() {
  local name=${1:-}
  [ -n "$name" ] || fail "Usage: ./clank.sh allow NAME[:PORT]  (NAME:PORT to open clank directly, NAME alone behind a reverse proxy on 80/443)"
  case ,$(env_get CLANK_ALLOWED_HOSTS), in *,"$name",*) say "$name is already allowed."; return ;; esac
  env_set CLANK_ALLOWED_HOSTS "$(env_get CLANK_ALLOWED_HOSTS),$name"
  say "clank now also answers to $name."
  docker inspect clank-gateway >/dev/null 2>&1 && compose up -d gateway >/dev/null 2>&1 && say "Restarted the gateway." || true
}

uninstall() {
  local remove=${1:-}
  [ -f "$ENV_FILE" ] || fail "clank isn't set up here."
  if [ "$remove" = --remove-data ]; then
    compose down --volumes --remove-orphans
    rm -f "$ENV_FILE"
    say "clank and all its data are removed. Docker and the downloaded images stay (docker image prune -a frees them)."
  else
    compose down --remove-orphans
    say "clank is stopped and removed. Your data stays in the clank_* volumes; ./clank.sh brings it back."
  fi
}

cmd=${1:-up}
shift || true
case $cmd in
  up|start) up ;;
  pair) pair "${1:-}" ;;
  allow) allow "${1:-}" ;;
  status) compose ps ;;
  logs) compose logs --tail=200 -f "$@" ;;
  stop) compose stop ;;
  update) git -C "$DIR/.." pull --ff-only && exec "$DIR/clank.sh" up ;;
  uninstall) uninstall "${1:-}" ;;
  -h|--help|help) sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
  *) fail "Unknown command: $cmd (try ./clank.sh help)" ;;
esac
