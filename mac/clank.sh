#!/bin/bash
# clank on a Mac: starts and stops the containers, and opens clank's window. It never sends the
# agent a prompt or changes a setting: that's what clank's own window is for.
#
#   clank.sh [open]             Start Docker Desktop and clank if needed, then open clank's window
#                               (what Clank.app runs). The first time, also downloads or builds clank.
#   clank.sh stop               Stop clank (Docker Desktop keeps running)
#   clank.sh status             What's running
#   clank.sh logs [service]     The containers' logs
#   clank.sh apply              Recreate what changed (after Settings -> Folders; run by the host helper)
#   clank.sh signout-all        Sign every clank window out
#   clank.sh uninstall [--remove-data]
#                               Remove clank's containers, Clank.app and the host helper (and with
#                               --remove-data, its volumes, settings and this copy of clank)
#   clank.sh app                Make ~/Applications/Clank.app (get.sh runs this)
#   clank.sh install-docker     Download Docker Desktop, check it's Docker's, install it (asks for
#                               your password; get.sh runs this after you accept Docker's terms)
#
# Your data: Docker volumes clank_* and ~/Library/Application Support/Clank (settings, shared
# folders, the .env with the server password and the host helper's token, readable only by you).
# Written for macOS's own /bin/bash (3.2).
#
# On Linux this same script runs clank, with linux/clank-linux.sh in place of the Mac-only parts
# (Docker Desktop, launchd, Clank.app, the window): see linux/README.md.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd -P)
. "$HERE/clank-common.sh"

VERSION=$(tr -d '[:space:]' < "$HERE/VERSION")
COMPOSE_FILE="$HERE/docker-compose.yml"
STATUS_FILE="$CLANK_DATA/status"
LOG="$CLANK_DATA/build.log"
LABEL=io.github.caelenm.clank.host
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
APP="$HOME/Applications/Clank.app"
# Wording that names the computer and where clank is opened from.
COMPUTER="this Mac"
REOPEN="from Applications"
# Clank.app and launchd start this with a bare PATH; these are where Docker Desktop puts its CLI.
PATH="$PATH:/usr/local/bin:/opt/homebrew/bin:$HOME/.docker/bin:/Applications/Docker.app/Contents/Resources/bin"
export PATH

# Progress: printed, and written where Clank.app shows it. The last line is "done" or "error: …".
say() {
  printf '%s\n' "$*" >&2
  clank_mkdata
  printf '%s\n' "$*" > "$STATUS_FILE"
}
fail() {
  say "error: $*"
  exit 1
}

# ---------------------------------------------------------------------------------------------
# Docker

docker_app() {
  local a
  for a in /Applications/Docker.app "$HOME/Applications/Docker.app"; do
    [ -d "$a" ] && { printf '%s' "$a"; return 0; }
  done
  return 1
}

docker_up() { command -v docker >/dev/null 2>&1 && docker info --format '{{.ServerVersion}}' >/dev/null 2>&1; }

start_docker_desktop() {
  docker_up && return 0
  local app deadline steady
  app=$(docker_app) || fail "Docker Desktop isn't installed. Run the install command again; it installs Docker Desktop for you."
  say "Starting Docker Desktop..."
  open -g "$app"
  deadline=$(($(date +%s) + 300))
  while [ "$(date +%s)" -lt $deadline ]; do
    # Up for 15 seconds in a row: on its first start Docker Desktop answers, then restarts itself.
    if docker_up; then
      steady=1
      for _ in 1 2 3 4 5; do
        sleep 3
        docker_up || { steady=0; break; }
      done
      [ $steady = 1 ] && return 0
    fi
    sleep 2
  done
  fail "Docker Desktop didn't start within 5 minutes. Open Docker Desktop, finish anything it asks, then open clank again."
}

compose() {
  local files=(-f "$COMPOSE_FILE")
  if [ -f "$CLANK_FOLDERS" ] && grep -q '"server"' "$CLANK_FOLDERS"; then files+=(-f "$CLANK_FOLDERS"); fi
  docker compose -p clank --env-file "$CLANK_ENV" "${files[@]}" "$@"
}

# ---------------------------------------------------------------------------------------------
# Setup: the .env (secrets, ports, version), on the first run and after an update.

port_free() { ! lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

initialize() {
  local p
  if [ -z "$(clank_env_get COMPOSE_PROFILES)" ]; then
    if [ -n "$(clank_env_get CLANK_VERSION)" ]; then clank_env_set COMPOSE_PROFILES voice
    else clank_env_set COMPOSE_PROFILES core; fi
  fi
  [ -n "$(clank_env_get APP_PASSWORD)" ] || clank_env_set APP_PASSWORD "$(clank_secret)"
  [ -n "$(clank_env_get CLANK_HOST_TOKEN)" ] || clank_env_set CLANK_HOST_TOKEN "$(clank_secret)"
  if [ -z "$(clank_env_get CLANK_PORT)" ]; then
    p=8517
    while { ! port_free $p || ! port_free $((p + 1)); } && [ $p -lt 8600 ]; do p=$((p + 2)); done
    clank_env_set CLANK_PORT "$p"
    clank_env_set CLANK_HOST_PORT "$((p + 1))"
  fi
  [ "$(clank_env_get CLANK_VERSION)" = "$VERSION" ] || clank_env_set CLANK_VERSION "$VERSION"
  [ -f "$CLANK_FOLDERS" ] || clank_write_override
}

registry() {
  local r
  r=$(clank_env_get CLANK_REGISTRY)
  printf '%s' "${r:-ghcr.io/caelenm}"
}

images_present() {
  local n reg
  reg=$(registry)
  for n in $TARGETS; do
    docker image inspect "$reg/clank-$n:$VERSION" >/dev/null 2>&1 || return 1
  done
}

# Runs a command in the background while the status counts the minutes.
with_progress() {
  local text=$1 pid start
  shift
  "$@" >>"$LOG" 2>&1 &
  pid=$!
  start=$(date +%s)
  while kill -0 $pid 2>/dev/null; do
    say "$text $((($(date +%s) - start) / 60)) min"
    sleep 5
  done
  wait $pid
}

# When the images can't be pulled: build them here from this copy of clank (get.sh downloads the
# whole repository). Slow (20-40 minutes), but needs no account anywhere.
build_images() {
  local context="$HERE/../apps/clank" reg t try
  [ -f "$context/Dockerfile" ] || { echo "no source to build from ($context)"; return 1; }
  reg=$(registry)
  for t in $TARGETS; do
    docker image inspect "$reg/clank-$t:$VERSION" >/dev/null 2>&1 && continue
    # Twice: a build that dies because Docker Desktop restarted under it gets one more go.
    for try in 1 2; do
      if docker build --target "$t" -t "$reg/clank-$t:$VERSION" "$context"; then break; fi
      [ $try = 2 ] && { echo "building $t failed"; return 1; }
      for _ in $(seq 60); do sleep 5; docker_up && break; done
    done
  done
}

# Compare the local repository digest with the registry's multi-arch index.
# Pin successful checks per version so offline restarts need no registry.
verify_images() {
  local target reg name key pin digest refs
  reg=$(registry)
  for target in $TARGETS; do
    name="$reg/clank-$target"
    key="CLANK_PIN_${target//-/_}_${VERSION//./_}"
    pin=$(clank_env_get "$key")
    refs=$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$name:$VERSION") || return 1
    if [ -z "$refs" ] && [ "${CLANK_BUILD_FROM_SOURCE:-0}" = 1 ]; then continue; fi
    if [ -z "$pin" ]; then
      digest=$(docker buildx imagetools inspect "$name:$VERSION" 2>/dev/null | awk '$1=="Digest:" && !seen++ {print $2}') || return 1
      [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
      pin="$name@$digest"
    fi
    printf '%s\n' "$refs" | grep -Fxq "$pin" || return 1
    [ "$(clank_env_get "$key")" = "$pin" ] || clank_env_set "$key" "$pin"
  done
}

recover_start() {
  local healthy
  healthy=$(clank_env_get CLANK_HEALTHY_VERSION)
  if [ "${CLANK_ROLLBACK:-0}" != 1 ] && [ -n "$healthy" ] && [ "$healthy" != "$VERSION" ] &&
      [ "$healthy" = "$(clank_env_get CLANK_PREVIOUS_VERSION)" ]; then
    say "Startup failed for $VERSION. Restoring the last healthy release $healthy."
    CLANK_ROLLBACK=1 start_clank
    return
  fi
  fail "$1"
}

start_clank() {
  local port
  local previous
  previous=$(clank_env_get CLANK_VERSION)
  local profiles
  profiles=${COMPOSE_PROFILES:-$(clank_env_get COMPOSE_PROFILES)}
  if [ -z "$profiles" ] && [ -n "$previous" ]; then profiles=voice; fi
  if [ "$profiles" = core ] && [ -n "$previous" ] && [ "${CLANK_ROLLBACK:-0}" != 1 ] &&
    docker cp clank-gateway:/state/install-voice - >/dev/null 2>&1; then
    profiles=voice
    clank_env_set COMPOSE_PROFILES voice
  fi
  local server_image
  server_image=$(clank_env_get CLANK_SERVER_IMAGE)
  if [ -z "$server_image" ]; then
    if [ -z "$previous" ]; then server_image=server-core; else server_image=server; fi
    clank_env_set CLANK_SERVER_IMAGE "$server_image"
  fi
  if [ "$server_image" = server-core ] && [ "${CLANK_ROLLBACK:-0}" != 1 ] &&
    docker cp clank-gateway:/state/install-documents - >/dev/null 2>&1; then
    server_image=server
    clank_env_set CLANK_SERVER_IMAGE server
  fi
  case ",$profiles," in
    *,voice,*|*,\*,*) TARGETS="$server_image gateway egress speech" ;;
    *) TARGETS="$server_image gateway egress" ;;
  esac
  if [ "${CLANK_ROLLBACK:-0}" = 1 ]; then
    VERSION=$(clank_env_get CLANK_PREVIOUS_VERSION)
    [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "No previous version recorded."
    images_present || fail "Previous images are no longer cached."
    say "Using the previous release $VERSION"
  elif [ -n "$previous" ] && [ "$previous" != "$VERSION" ] && [ "$previous" = "$(clank_env_get CLANK_HEALTHY_VERSION)" ]; then
    clank_env_set CLANK_PREVIOUS_VERSION "$previous"
  fi
  initialize
  if ! images_present; then
    for attempt in 1 2 3; do
      with_progress "Downloading clank $VERSION (attempt $attempt of 3)..." compose pull || true
      images_present && break
      [ "$attempt" = 3 ] || sleep 2
    done
    if ! images_present; then
      [ "${CLANK_BUILD_FROM_SOURCE:-0}" = 1 ] || fail "Missing images for $VERSION. Check registry access, disk space and Docker. See $LOG. Retry or explicitly set CLANK_BUILD_FROM_SOURCE=1 for a 20-40 minute build."
      with_progress "Building clank $VERSION on $COMPUTER (first run only, 20-40 minutes)..." build_images \
        || fail "Couldn't download or build clank. See $LOG"
      images_present || fail "Couldn't download or build clank. See $LOG"
    fi
  fi
  verify_images || { recover_start "Image digest verification failed. Check registry access and Docker Buildx."; return; }
  say "Starting clank..."
  compose up -d --remove-orphans >>"$LOG" 2>&1 || { recover_start "clank didn't start. See $LOG"; return; }
  # Ready when the gateway serves its UI (it answers 503 until it has found the sandbox).
  port=$(clank_env_get CLANK_PORT)
  for _ in $(seq 180); do
    curl -fsS -m 3 -o /dev/null "http://127.0.0.1:$port/manifest.webmanifest" 2>/dev/null && {
      clank_env_set CLANK_HEALTHY_VERSION "$VERSION"
      return 0
    }
    sleep 1
  done
  recover_start "clank started but isn't answering. See: clank.sh logs gateway"
}

# ---------------------------------------------------------------------------------------------
# The host helper: a launchd socket on 127.0.0.1 that runs clank-host.sh per connection.

xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

install_helper() {
  local port tmp
  port=$(clank_env_get CLANK_HOST_PORT)
  mkdir -p "$(dirname "$PLIST")"
  tmp="$PLIST.tmp.$$"
  cat > "$tmp" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$(xml "$HERE/clank-host.sh")</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>CLANK_DATA</key><string>$(xml "$CLANK_DATA")</string></dict>
  <key>Sockets</key>
  <dict>
    <key>Listeners</key>
    <dict>
      <key>SockNodeName</key><string>127.0.0.1</string>
      <key>SockServiceName</key><string>$port</string>
      <key>SockType</key><string>stream</string>
      <key>SockFamily</key><string>IPv4</string>
    </dict>
  </dict>
  <key>inetdCompatibility</key><dict><key>Wait</key><false/></dict>
  <key>AbandonProcessGroup</key><true/>
</dict>
</plist>
PLIST
  if [ -f "$PLIST" ] && cmp -s "$tmp" "$PLIST" && launchctl print "gui/$UID/$LABEL" >/dev/null 2>&1; then
    rm -f "$tmp"
    return 0
  fi
  mv -f "$tmp" "$PLIST"
  launchctl bootout "gui/$UID/$LABEL" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/$UID" "$PLIST" || say "Settings -> Folders won't work: the host helper didn't load."
}

remove_helper() {
  launchctl bootout "gui/$UID/$LABEL" >/dev/null 2>&1 || true
  rm -f "$PLIST"
}

# ---------------------------------------------------------------------------------------------
# The window

find_browser() {
  local name dir
  for name in "Google Chrome" "Microsoft Edge" "Brave Browser" "Chromium"; do
    for dir in /Applications "$HOME/Applications"; do
      [ -d "$dir/$name.app" ] && { printf '%s' "$dir/$name.app"; return 0; }
    done
  done
  return 1
}

open_window() {
  local out token url
  say "Opening clank..."
  # A one-time sign-in for this window (good for a minute). It goes in the URL's fragment, which the
  # browser never sends to the server.
  out=$(docker exec clank-gateway node /app/pair.mjs 2>&1) || fail "Couldn't sign the window in: $out"
  token=$(printf '%s\n' "$out" | tail -n 1)
  url="http://localhost:$(clank_env_get CLANK_PORT)/clank/pair#t=$token"
  launch_window "$url"
  say "done"
}

launch_window() {
  local url=$1 browser
  if browser=$(find_browser); then
    # clank's own browser profile: its sign-in cookie lives only there, away from the sites you browse.
    open -na "$browser" --args --user-data-dir="$CLANK_DATA/Window" --app="$url" \
      --no-first-run --no-default-browser-check --disable-sync
  else
    # Safari keeps its cookies where other apps can't read them (macOS privacy protection).
    open -a Safari "$url"
  fi
}

# ---------------------------------------------------------------------------------------------
# Clank.app: Dock, Launchpad and Spotlight. Made here with macOS's own AppleScript compiler, so
# there's nothing downloaded for Gatekeeper to stop. It runs `clank.sh open` and shows its progress.

applescript_str() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  printf '"%s"' "$s"
}

make_app() {
  local src icon
  src=$(mktemp -t clank-app)
  cat > "$src" <<APPLESCRIPT
on run
	set clank to $(applescript_str "$HERE/clank.sh")
	set statusFile to $(applescript_str "$STATUS_FILE")
	do shell script "rm -f " & quoted form of statusFile & "; nohup /bin/bash " & quoted form of clank & " open >/dev/null 2>&1 &"
	set progress total steps to -1
	set progress description to "Starting clank..."
	set progress additional description to "The first start downloads or builds clank, which takes a while."
	repeat 7200 times
		delay 1
		set s to ""
		try
			set s to do shell script "cat " & quoted form of statusFile
		end try
		if s is "done" then exit repeat
		if s starts with "error: " then
			display dialog (text 8 thru -1 of s) with title "clank" buttons {"OK"} default button 1 with icon stop
			exit repeat
		end if
		if s is not "" then set progress description to s
	end repeat
end run
APPLESCRIPT
  mkdir -p "$(dirname "$APP")"
  rm -rf "$APP"
  osacompile -o "$APP" "$src"
  rm -f "$src"
  icon="$HERE/../apps/clank/web/public/icon-512.png"
  if [ -f "$icon" ]; then
    sips -s format icns "$icon" --out "$APP/Contents/Resources/applet.icns" >/dev/null 2>&1 || true
  fi
  /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier io.github.caelenm.clank" "$APP/Contents/Info.plist" 2>/dev/null \
    || /usr/libexec/PlistBuddy -c "Add :CFBundleIdentifier string io.github.caelenm.clank" "$APP/Contents/Info.plist"
  # Re-seal it after the changes (an ad-hoc signature: it's made on this Mac, not downloaded).
  codesign --force --deep -s - "$APP" >/dev/null 2>&1 || true
  touch "$APP"
  echo "Made $APP"
}

# ---------------------------------------------------------------------------------------------
# Docker Desktop (get.sh runs this after you accept Docker's terms).

install_docker() {
  local arch tmp mnt app
  if docker_app >/dev/null; then echo "Docker Desktop is already installed."; return 0; fi
  case $(uname -m) in
    arm64) arch=arm64 ;;
    x86_64) arch=amd64 ;;
    *) fail "Docker Desktop needs an Apple silicon or Intel Mac." ;;
  esac
  tmp=$(mktemp -d -t clank-docker)
  mnt="$tmp/mnt"
  mkdir "$mnt"
  echo "Downloading Docker Desktop ($arch, about 600 MB)..."
  curl -fL --progress-bar -o "$tmp/Docker.dmg" "https://desktop.docker.com/mac/main/$arch/Docker.dmg"
  hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$mnt" "$tmp/Docker.dmg" >/dev/null
  app="$mnt/Docker.app"
  # Only Docker's own app, signed by Docker Inc (Apple Team ID 9BNSXJN65R) and accepted by
  # Gatekeeper (notarized), gets installed.
  if ! codesign --verify --deep --strict -R='anchor apple generic and certificate leaf[subject.OU] = "9BNSXJN65R"' "$app" \
    || ! spctl --assess --type execute "$app" 2>/dev/null; then
    hdiutil detach "$mnt" -quiet || true
    rm -rf "$tmp"
    fail "The downloaded Docker Desktop isn't signed by Docker Inc, so it wasn't installed."
  fi
  echo "Installing Docker Desktop (macOS asks for your password)..."
  # --accept-license: get.sh showed Docker's terms and you accepted them there.
  # --user: Docker's privileged setup happens now, so it doesn't ask again on its first start.
  sudo "$app/Contents/MacOS/install" --accept-license --user="$(id -un)"
  hdiutil detach "$mnt" -quiet || true
  rm -rf "$tmp"
}

remove_app() { rm -rf "$APP"; }

# ---------------------------------------------------------------------------------------------
# Linux: the same clank, with these Mac-only parts replaced (Docker Engine, systemd, a launcher in
# the app menu, the window). Anything a platform adds as cmd_<name> is a command too.

if [ "$(uname -s)" = Linux ]; then
  # shellcheck source=../linux/clank-linux.sh
  . "$HERE/../linux/clank-linux.sh"
fi

# ---------------------------------------------------------------------------------------------

cmd=${1:-open}
case $cmd in
  open)
    rm -f "$STATUS_FILE"
    start_docker_desktop
    start_clank
    install_helper
    open_window
    ;;
  apply)
    docker_up || exit 1
    initialize
    rc=0
    out=$(compose up -d --remove-orphans 2>&1) || rc=$?
    printf '%s apply: exit %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$rc" "$out" >> "$CLANK_DATA/host.log"
    exit $rc
    ;;
  stop) docker_up && compose stop ;;
  status) compose ps ;;
  logs) if [ -n "${2:-}" ]; then compose logs --tail 200 "$2"; else compose logs --tail 200; fi ;;
  signout-all)
    docker exec clank-gateway node /app/pair.mjs --reset >/dev/null
    echo "Every clank window is signed out. Open clank $REOPEN to sign in again."
    ;;
  uninstall)
    if docker_up && [ -f "$CLANK_ENV" ]; then
      if [ "${2:-}" = --remove-data ]; then compose down -v --remove-orphans; else compose down --remove-orphans; fi
    fi
    remove_helper
    remove_app
    if [ "${2:-}" = --remove-data ]; then rm -rf "$CLANK_DATA"; echo "Removed clank and its data."; else echo "Removed clank. Your data is still in Docker (volumes clank_*) and $CLANK_DATA."; fi
    ;;
  app) make_app ;;
  install-docker) install_docker ;;
  *)
    if [ "$(type -t "cmd_$cmd" 2>/dev/null)" = function ]; then shift; "cmd_$cmd" "$@"; exit $?; fi
    echo "usage: clank.sh [open|stop|status|logs [service]|apply|signout-all|uninstall [--remove-data]|app|install-docker]" >&2; exit 2 ;;
esac
