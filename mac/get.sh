#!/bin/bash
# clank on a Mac in one command. In Terminal:
#
#   curl -fsSL https://raw.githubusercontent.com/caelenm/clank/mac/mac/get.sh | bash
#
# Downloads clank into ~/Library/Application Support/Clank/src, installs Docker Desktop if it's
# missing (after you accept Docker's terms; macOS asks for your password once), adds Clank to your
# Applications and opens it. Run it again to update.
#
# Nothing here needs signing: files fetched with curl aren't quarantined, and Clank.app is made on
# your Mac by macOS's own AppleScript compiler. The only thing installed from elsewhere is Docker
# Desktop, and only after checking it's signed by Docker Inc and notarized by Apple.
#
# Everything is in a function, so a download cut short runs nothing.

clank_get() {
  set -eu
  local branch=${CLANK_BRANCH:-mac}
  local data="$HOME/Library/Application Support/Clank"
  local src="$data/src" tmp dir clank answer

  if [ "$(uname -s)" != Darwin ]; then echo "This installs clank on a Mac. On Windows, see windows/README.md." >&2; return 1; fi

  echo "Downloading clank ($branch)..."
  tmp=$(mktemp -d -t clank-get)
  curl -fsSL "https://github.com/caelenm/clank/archive/refs/heads/$branch.tar.gz" | tar -xz -C "$tmp"
  dir=$(find "$tmp" -mindepth 1 -maxdepth 1 -type d | head -n 1)
  if [ -z "$dir" ] || [ ! -f "$dir/mac/clank.sh" ]; then rm -rf "$tmp"; echo "The download doesn't look like clank." >&2; return 1; fi
  mkdir -p "$data"
  chmod 700 "$data"
  rm -rf "$src"
  mv "$dir" "$src"
  rm -rf "$tmp"
  clank="$src/mac/clank.sh"
  echo "clank $(tr -d '[:space:]' < "$src/mac/VERSION") is in $src"

  if [ ! -d /Applications/Docker.app ] && [ ! -d "$HOME/Applications/Docker.app" ]; then
    echo
    echo "clank runs in Docker. Docker Desktop isn't installed yet."
    echo "It is free for personal use, education, non-commercial open source and businesses with fewer than"
    echo "250 employees and under \$10 million in revenue; larger businesses need a paid Docker subscription."
    echo "Docker Subscription Service Agreement: https://www.docker.com/legal/docker-subscription-service-agreement/"
    # From the terminal, not the pipe this script came in on.
    printf 'Type yes to accept Docker'"'"'s terms and install Docker Desktop (macOS asks for your password): '
    read -r answer < /dev/tty || answer=""
    if [ "$answer" != yes ]; then
      echo "Not installing Docker Desktop. Install it yourself from docker.com, then run this command again."
      return 1
    fi
    /bin/bash "$clank" install-docker < /dev/tty
  fi

  /bin/bash "$clank" app
  echo "Added Clank to your Applications (and Launchpad)."
  echo "Opening clank. The first start downloads or builds its containers, which takes a while; a small window shows progress."
  open "$HOME/Applications/Clank.app"
}

clank_get "$@"
