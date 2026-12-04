# clank on Linux: sourced by mac/clank.sh, which is the same script on both systems. Everything
# else (the .env, pulling or building the images, starting, signing the window in, apply, stop,
# status, logs, uninstall) is shared; this replaces only what a Mac does differently:
#
#   Mac                                  Linux
#   Docker Desktop                       Docker Engine 28+ (get.docker.com), you in the docker group
#   launchd socket for the host helper   a systemd user socket (clank-host.socket)
#   host.docker.internal → the Mac       → this machine's address on clank's own network (clank0)
#   Clank.app                            a launcher in the app menu, and ~/.local/bin/clank
#   Chrome app window or Safari          Chrome/Chromium/Edge/Brave app window, or your browser
# shellcheck shell=bash disable=SC2034

LINUX_DIR=$(cd "$HERE/../linux" && pwd -P)
APP="${XDG_DATA_HOME:-$HOME/.local/share}/applications/clank.desktop"
ICON="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/512x512/apps/clank.png"
BIN="$HOME/.local/bin/clank"
UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
COMPUTER="this computer"
REOPEN="from your app menu"

# ---------------------------------------------------------------------------------------------
# Docker Engine

docker_version_ok() {
  local v
  v=$(docker version --format '{{.Server.Version}}' 2>/dev/null) || return 1
  # gateway_mode_ipv4=isolated: the sandbox network gets no address on this machine (Docker 28+).
  [ "${v%%.*}" -ge 28 ] 2>/dev/null
}

start_docker_desktop() {
  docker_up && { docker_version_ok || fail "Docker $(docker version --format '{{.Server.Version}}') is too old: clank's sandbox needs Docker Engine 28 or newer. See https://docs.docker.com/engine/install/"; return 0; }
  command -v docker >/dev/null 2>&1 || fail "Docker isn't installed. Run the install command again; it installs Docker for you."
  if [ -S /var/run/docker.sock ] && ! [ -w /var/run/docker.sock ]; then
    if id -nG | tr ' ' '\n' | grep -qx docker; then fail "Can't use Docker's socket. Check: ls -l /var/run/docker.sock"; fi
    if getent group docker | cut -d: -f4 | tr ',' '\n' | grep -qx "$(id -un)"; then
      fail "You were just added to the docker group. Log out and back in (or restart), then open clank again."
    fi
    fail "You aren't in the docker group: sudo usermod -aG docker $(id -un), then log out and back in."
  fi
  say "Starting Docker..."
  # Polkit may ask for your password in a dialog; without one, this fails and says how.
  systemctl start docker.service >/dev/null 2>&1 || true
  for _ in $(seq 30); do docker_up && return 0; sleep 2; done
  fail "Docker isn't running. Start it with: sudo systemctl enable --now docker"
}

port_free() { ! (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

compose() {
  local files=(-f "$COMPOSE_FILE" -f "$LINUX_DIR/docker-compose.linux.yml")
  if docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q '"nvidia"'; then files+=(-f "$LINUX_DIR/docker-compose.gpu.yml"); fi
  if [ -f "$CLANK_FOLDERS" ] && grep -q '"server"' "$CLANK_FOLDERS"; then files+=(-f "$CLANK_FOLDERS"); fi
  docker compose -p clank --env-file "$CLANK_ENV" "${files[@]}" "$@"
}

# The Mac's setup, plus clank's own network: a subnet nothing else on this machine routes, whose
# first address is this machine on bridge clank0. The host helper listens there, so the gateway
# reaches it as host.docker.internal; the LAN can't (it's not on the LAN), and neither can the agent
# (the sandbox network has no address on this machine, and egress refuses private addresses).
eval "mac_$(declare -f initialize)"
initialize() {
  mac_initialize
  [ -n "$(clank_env_get CLANK_SUBNET)" ] && return 0
  local n routes
  routes=$(ip -4 route 2>/dev/null || true)
  for n in 172.30.85 172.29.85 172.28.85 10.213.85 10.214.85 192.168.213; do
    case $routes in *"$n."*) continue ;; esac
    clank_env_set CLANK_SUBNET "$n.0/24"
    clank_env_set CLANK_HOST_IP "$n.1"
    return 0
  done
  fail "No free subnet for clank's network. Set CLANK_SUBNET and CLANK_HOST_IP in $CLANK_ENV."
}

# ---------------------------------------------------------------------------------------------
# The host helper: a systemd user socket on clank0 that runs mac/clank-host.sh per connection.

unit_quote() { printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/%/%%/g')"; }

install_helper() {
  local ip port changed=0 f tmp
  command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1 \
    || { say "Settings -> Folders won't work: no systemd user session."; return 0; }
  ip=$(clank_env_get CLANK_HOST_IP)
  port=$(clank_env_get CLANK_HOST_PORT)
  mkdir -p "$UNITS"
  tmp=$(mktemp)
  cat > "$tmp" <<UNIT
# clank's host helper (Settings -> Folders), written by clank. Reached by clank's gateway only.
[Socket]
ListenStream=$ip:$port
# clank0 gets this address when clank starts; listen before that.
FreeBind=yes
Accept=yes
MaxConnections=8

[Install]
WantedBy=sockets.target
UNIT
  f="$UNITS/clank-host.socket"
  cmp -s "$tmp" "$f" || { mv -f "$tmp" "$f"; changed=1; }
  cat > "$tmp" <<UNIT
[Unit]
Description=clank host helper (Settings -> Folders)

[Service]
ExecStart=/bin/bash $(unit_quote "$HERE/clank-host.sh")
Environment=$(unit_quote "CLANK_DATA=$CLANK_DATA")
StandardInput=socket
StandardOutput=socket
# It starts clank.sh apply after replying; that must outlive it.
KillMode=process
UNIT
  f="$UNITS/clank-host@.service"
  cmp -s "$tmp" "$f" || { mv -f "$tmp" "$f"; changed=1; }
  rm -f "$tmp"
  # The folder picker is a window: it needs this desktop session's display.
  systemctl --user import-environment DISPLAY WAYLAND_DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS XDG_CURRENT_DESKTOP 2>/dev/null || true
  if [ $changed = 1 ]; then
    systemctl --user daemon-reload
    systemctl --user stop clank-host.socket >/dev/null 2>&1 || true
  fi
  systemctl --user enable --now clank-host.socket >/dev/null 2>&1 || say "Settings -> Folders won't work: the host helper didn't start."
}

remove_helper() {
  command -v systemctl >/dev/null 2>&1 && systemctl --user disable --now clank-host.socket >/dev/null 2>&1 || true
  rm -f "$UNITS/clank-host.socket" "$UNITS/clank-host@.service"
  command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload >/dev/null 2>&1 || true
}

# ---------------------------------------------------------------------------------------------
# The window

find_browser() {
  local b
  for b in google-chrome google-chrome-stable chromium chromium-browser microsoft-edge microsoft-edge-stable brave-browser brave; do
    command -v "$b" >/dev/null 2>&1 && { command -v "$b"; return 0; }
  done
  return 1
}

launch_window() {
  local url=$1 browser profile="$CLANK_DATA/Window"
  if [ -z "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
    say "No desktop here. On this computer, open within a minute: $url"
    return 0
  fi
  if browser=$(find_browser); then
    # A snap browser can't use folders under hidden ones like ~/.local; its own folder it can.
    case $(readlink -f "$browser") in */snap/*) profile="$HOME/snap/$(basename "$browser")/common/clank-window" ;; esac
    # clank's own browser profile: its sign-in cookie lives only there, away from the sites you browse.
    nohup "$browser" --user-data-dir="$profile" --app="$url" --class=clank \
      --no-first-run --no-default-browser-check --disable-sync >/dev/null 2>&1 &
  else
    # Your default browser (its cookie then lives in your everyday profile; see linux/README.md).
    nohup xdg-open "$url" >/dev/null 2>&1 &
  fi
}

# ---------------------------------------------------------------------------------------------
# The launcher in the app menu (what Clank.app is on a Mac), and `clank` on your PATH.

make_app() {
  # The launcher's Exec line quotes the path; these would need escaping there, so they're refused.
  case $HERE in *[\"\\\`\$]*) fail "clank can't make a launcher from a folder whose path has \", \\, \` or \$ in it: $HERE" ;; esac
  mkdir -p "$(dirname "$APP")" "$(dirname "$ICON")" "$(dirname "$BIN")"
  cp "$HERE/../apps/clank/web/public/icon-512.png" "$ICON"
  cat > "$APP.tmp" <<DESKTOP
[Desktop Entry]
Type=Application
Name=clank
GenericName=Coding agent
Comment=A sandboxed coding agent, in its own window
Exec=/bin/bash "$HERE/clank.sh" launch
Icon=clank
Terminal=false
Categories=Development;IDE;
Keywords=agent;ai;code;opencode;
StartupNotify=true
StartupWMClass=clank
DESKTOP
  mv -f "$APP.tmp" "$APP"
  cat > "$BIN" <<WRAPPER
#!/bin/sh
# clank's command (written by clank.sh app): clank [open|stop|status|logs|signout-all|uninstall|...]
exec /bin/bash $(printf '%q' "$HERE/clank.sh") "\$@"
WRAPPER
  chmod 755 "$BIN"
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q "$(dirname "$APP")" 2>/dev/null || true
  command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q -t "$(dirname "$(dirname "$(dirname "$ICON")")")" 2>/dev/null || true
  echo "Made $APP and $BIN"
}

remove_app() { rm -f "$APP" "$ICON" "$BIN"; }

# What the launcher runs: `clank.sh open` in the background, with its progress in a small window
# (zenity or kdialog), or notifications, and errors in a dialog.
cmd_launch() {
  local s="" last="" pid
  rm -f "$STATUS_FILE"
  nohup /bin/bash "$HERE/clank.sh" open >/dev/null 2>&1 &
  pid=$!
  if command -v zenity >/dev/null 2>&1; then
    {
      while kill -0 $pid 2>/dev/null || [ -f "$STATUS_FILE" ]; do
        s=$(cat "$STATUS_FILE" 2>/dev/null || true)
        case $s in done|error:*) break ;; esac
        [ -n "$s" ] && [ "$s" != "$last" ] && { printf '# %s\n' "$s"; last=$s; }
        kill -0 $pid 2>/dev/null || break
        sleep 1
      done
      echo 100
    } | zenity --progress --pulsate --auto-close --no-cancel --title=clank --text="Starting clank..." 2>/dev/null || true
  else
    command -v notify-send >/dev/null 2>&1 && notify-send -i clank clank "Starting clank..." 2>/dev/null || true
  fi
  wait $pid 2>/dev/null || true
  s=$(cat "$STATUS_FILE" 2>/dev/null || true)
  case $s in
    error:*)
      s=${s#error: }
      if command -v zenity >/dev/null 2>&1; then zenity --error --title=clank --text="$s" 2>/dev/null
      elif command -v kdialog >/dev/null 2>&1; then kdialog --title clank --error "$s" 2>/dev/null
      elif command -v notify-send >/dev/null 2>&1; then notify-send -u critical -i clank clank "$s"
      fi
      return 1 ;;
  esac
}

# ---------------------------------------------------------------------------------------------
# Docker Engine (get.sh runs this after you say yes): Docker's own install script, which adds
# Docker's apt/dnf repository; then you in the docker group. Asks for your password (sudo).

install_docker() {
  local tmp
  if command -v docker >/dev/null 2>&1; then echo "Docker is already installed."; else
    tmp=$(mktemp)
    echo "Downloading Docker's install script (https://get.docker.com)..."
    curl -fsSL https://get.docker.com -o "$tmp"
    echo "Installing Docker Engine (asks for your password)..."
    sudo sh "$tmp"
    rm -f "$tmp"
  fi
  sudo systemctl enable --now docker.service
  if ! id -nG "$(id -un)" | tr ' ' '\n' | grep -qx docker; then
    # Using Docker without sudo. Note: the docker group is as powerful as root on this machine.
    sudo usermod -aG docker "$(id -un)"
    echo "Added you to the docker group (takes effect when you next log in)."
  fi
}

# With ufw on, this machine drops what containers send it, including the gateway's requests to the
# host helper on clank0. One rule lets just that through (asks for your password).
cmd_firewall() {
  command -v ufw >/dev/null 2>&1 || return 0
  initialize
  sudo -n true 2>/dev/null || [ -t 0 ] || return 0
  sudo ufw status 2>/dev/null | grep -q '^Status: active' || return 0
  local port
  port=$(clank_env_get CLANK_HOST_PORT)
  sudo ufw allow in on clank0 to "$(clank_env_get CLANK_HOST_IP)" port "$port" proto tcp comment "clank host helper" >/dev/null \
    && echo "ufw: allowed clank's gateway to reach its host helper (clank0, port $port)."
}
