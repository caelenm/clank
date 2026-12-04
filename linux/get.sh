#!/bin/bash
# clank on Linux in one command. In a terminal, as yourself (not root):
#
#   curl -fsSL https://raw.githubusercontent.com/caelenm/clank/linux/linux/get.sh | bash
#
# Downloads clank into ~/.local/share/clank/src, installs Docker Engine if it's missing (Docker's
# own install script; asks for your password), adds clank to your app menu and opens it. Run it
# again to update.
#
# Everything is in a function, so a download cut short runs nothing.

clank_get() {
  set -eu
  local branch=${CLANK_BRANCH:-linux}
  local data="${XDG_DATA_HOME:-$HOME/.local/share}/clank"
  local src="$data/src" tmp dir clank answer docker_ok=1

  if [ "$(uname -s)" != Linux ]; then echo "This installs clank on Linux. On a Mac, see mac/README.md; on Windows, windows/README.md." >&2; return 1; fi
  if [ "$(id -u)" = 0 ]; then echo "Run this as yourself, not as root: clank runs as you, and asks for your password only to install Docker." >&2; return 1; fi
  for t in curl tar; do command -v $t >/dev/null 2>&1 || { echo "Please install $t first." >&2; return 1; }; done

  echo "Downloading clank ($branch)..."
  tmp=$(mktemp -d -t clank-get.XXXXXX)
  curl -fsSL "https://github.com/caelenm/clank/archive/refs/heads/$branch.tar.gz" | tar -xz -C "$tmp"
  dir=$(find "$tmp" -mindepth 1 -maxdepth 1 -type d | head -n 1)
  if [ -z "$dir" ] || [ ! -f "$dir/mac/clank.sh" ] || [ ! -f "$dir/linux/clank-linux.sh" ]; then rm -rf "$tmp"; echo "The download doesn't look like clank for Linux." >&2; return 1; fi
  mkdir -p "$data"
  chmod 700 "$data"
  rm -rf "$src"
  mv "$dir" "$src"
  rm -rf "$tmp"
  # mac/clank.sh is clank's script on Linux too (linux/clank-linux.sh supplies the Linux parts).
  clank="$src/mac/clank.sh"
  echo "clank $(tr -d '[:space:]' < "$src/mac/VERSION") is in $src"

  if ! command -v docker >/dev/null 2>&1; then
    echo
    echo "clank runs in Docker, which isn't installed yet. This installs Docker Engine (free, open source)"
    echo "with Docker's own script (https://get.docker.com), which adds Docker's package repository,"
    echo "and adds you to the docker group so clank can use it without sudo."
    printf 'Type yes to install Docker Engine (asks for your password): '
    # From the terminal, not the pipe this script came in on.
    read -r answer < /dev/tty || answer=""
    if [ "$answer" != yes ]; then
      echo "Not installing Docker. Install Docker Engine 28 or newer yourself (https://docs.docker.com/engine/install/), then run this command again."
      return 1
    fi
    /bin/bash "$clank" install-docker < /dev/tty
  fi
  if ! docker info >/dev/null 2>&1; then
    if [ -S /var/run/docker.sock ] && ! [ -w /var/run/docker.sock ] && ! id -nG | tr ' ' '\n' | grep -qx docker; then
      if ! getent group docker | cut -d: -f4 | tr ',' '\n' | grep -qx "$(id -un)"; then
        printf 'clank needs you in the docker group (as powerful as root on this machine). Add you now? Type yes: '
        read -r answer < /dev/tty || answer=""
        [ "$answer" = yes ] || { echo "Then: sudo usermod -aG docker $(id -un), log out and back in, and run this command again."; return 1; }
        sudo usermod -aG docker "$(id -un)" < /dev/tty
      fi
      # The group applies from your next login; this first start uses it right away.
      docker_ok=0
    fi
  fi

  /bin/bash "$clank" app
  echo "Added clank to your app menu, and the command clank (~/.local/bin)."
  if ! command -v zenity >/dev/null 2>&1 && ! command -v kdialog >/dev/null 2>&1 && ! command -v yad >/dev/null 2>&1; then
    echo "For Settings -> Folders, install a folder chooser: zenity (most desktops) or kdialog (KDE)."
  fi

  echo "Starting clank. The first start downloads its containers (a few GB), or builds them here if they"
  echo "can't be downloaded (20-40 minutes, once)."
  if [ $docker_ok = 1 ]; then
    /bin/bash "$clank" open
    /bin/bash "$clank" firewall < /dev/tty || true
  else
    sg docker -c "/bin/bash $(printf '%q' "$clank") open"
    sg docker -c "/bin/bash $(printf '%q' "$clank") firewall" < /dev/tty || true
    echo "Log out and back in once, so clank's launcher can use Docker too."
  fi
}

clank_get "$@"
