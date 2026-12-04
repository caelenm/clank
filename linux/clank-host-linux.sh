# clank's host helper on Linux: sourced by mac/clank-host.sh (the same helper on both systems),
# replacing its two Mac-only parts. Everything else (the token, the requests, the grants, the
# Compose override) is shared.
# shellcheck shell=bash

# Your desktop's folder chooser; prints the chosen folder with links resolved (nothing when
# cancelled). CLANK_TEST_PICKER stands in for it in the tests.
pick() {
  local prompt="Share a folder with clank (read-only)" p=""
  [ "$1" = rw ] && prompt="Share a folder with clank (it may change files in it)"
  if [ -n "${CLANK_TEST_PICKER:-}" ]; then p=$CLANK_TEST_PICKER
  elif command -v zenity >/dev/null 2>&1; then p=$(zenity --file-selection --directory --title="$prompt" --filename="$HOME/" 2>/dev/null)
  elif command -v kdialog >/dev/null 2>&1; then p=$(kdialog --title "$prompt" --getexistingdirectory "$HOME" 2>/dev/null)
  elif command -v yad >/dev/null 2>&1; then p=$(yad --file --directory --title="$prompt" --filename="$HOME/" 2>/dev/null)
  else
    log "no folder chooser: install zenity (GNOME and most desktops) or kdialog (KDE)"
    return 0
  fi
  [ -n "$p" ] || return 0
  # Docker follows links, so judge (and share) where it really is. A path that doesn't exist (only
  # in the tests) is judged as given.
  readlink -f -- "$p" 2>/dev/null || printf '%s' "$p"
}

# Why a folder can't be shared (nothing when it can): only folders inside your home folder or on a
# removable or mounted disk, never your whole home, its hidden folders (~/.ssh, ~/.config, keys and
# settings), a whole disk, or clank's own folder.
refused() {
  local p=$1 home=${HOME%/} data=${CLANK_DATA%/} rest
  case $p in
    /*) ;;
    *) echo "That isn't a folder path."; return ;;
  esac
  case $p in
    *[[:cntrl:]]*) echo "Folders whose names have control characters (tabs, new lines) can't be shared."; return ;;
    */./*|*/../*|*/.|*/..) echo "That isn't a folder path."; return ;;
  esac
  if [ "$p" = "$data" ] || [ "${p#"$data"/}" != "$p" ]; then echo "That's clank's own folder, so it can't be shared."; return; fi
  if [ "$p" = "$home" ] || [ "$p" = /home ] || [ "$p" = /root ]; then echo "Your whole home folder can't be shared. Pick a folder inside it."; return; fi
  if [ "${p#"$home"/}" != "$p" ]; then
    rest=${p#"$home"/}
    case $rest in .*) echo "That's a hidden folder of settings and keys (like ~/.ssh or ~/.config), so it can't be shared."; return ;; esac
    return
  fi
  case $p in
    /media/*/*/*|/run/media/*/*/*|/mnt/*/*) return ;;
    /media/*/*|/run/media/*/*|/mnt/*) echo "A whole disk can't be shared. Pick a folder on it."; return ;;
  esac
  echo "Only folders in your home folder or on a mounted disk (/media, /mnt) can be shared."
}
