#!/bin/bash
# clank's host helper on a Mac: Settings -> Folders.
#
# The one part of clank that runs on the Mac itself, as you. It lets the gateway ask for a folder
# but never name one: adding a folder opens macOS's own folder picker, and the path is whatever you
# pick there. Then it mounts the folders you shared (folders.json, a Compose override) and restarts
# the containers (clank.sh apply).
#
# - launchd runs it, once per connection, on 127.0.0.1:<CLANK_HOST_PORT> only (the LaunchAgent that
#   clank.sh writes: a socket with inetdCompatibility, so the connection is stdin and stdout and
#   nothing stays running). Docker Desktop forwards host.docker.internal to it. The agent's container
#   has no route here: it's on an internal network, and egress refuses private addresses.
# - Every request needs the bearer token from the .env (CLANK_HOST_TOKEN), which only the gateway
#   container is given.
# - Shares only folders in a home folder or on an external disk (what Docker Desktop shares), and
#   never a home folder itself, ~/Library, a whole disk or clank's own folder.
#
# The same requests as windows/clank-host.ps1 (gateway/folders.mjs is the client):
#   GET /folders                     {"folders":[{"name","path","mode"}]}
#   POST /folders/pick {"mode"}      opens the picker; {"added":{…}|null,"restarting"}
#   PUT /folders/<name> {"mode"}     ro or rw
#   DELETE /folders/<name>           stop sharing it
set -u
export LC_ALL=C
HERE=$(cd "$(dirname "$0")" && pwd -P)
. "$HERE/clank-common.sh"
clank_mkdata
exec 2>>"$CLANK_DATA/host.log"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }

reply() {
  local reason
  case $1 in
    200) reason=OK ;; 400) reason="Bad Request" ;; 401) reason=Unauthorized ;; 404) reason="Not Found" ;;
    405) reason="Method Not Allowed" ;; 409) reason=Conflict ;; *) reason="Internal Server Error" ;;
  esac
  printf 'HTTP/1.1 %s %s\r\nContent-Type: application/json\r\nContent-Length: %s\r\nConnection: close\r\n\r\n%s' "$1" "$reason" "${#2}" "$2"
}
error_json() { printf '{"error":%s}' "$(clank_json_str "$1")"; }
# This computer's memory (whole GB) and CPU count: the most Settings → Resources may give the agent.
host_mem_gb() {
  if [ -n "${CLANK_TEST_MEM_GB:-}" ]; then echo "$CLANK_TEST_MEM_GB"
  elif [ -r /proc/meminfo ]; then awk '/^MemTotal:/ { print int($2 / 1048576) }' /proc/meminfo
  else echo $(( $(sysctl -n hw.memsize) / 1073741824 )); fi
}
host_cpus() {
  if [ -n "${CLANK_TEST_CPUS:-}" ]; then echo "$CLANK_TEST_CPUS"
  elif command -v nproc >/dev/null 2>&1; then nproc
  else sysctl -n hw.ncpu; fi
}

digest() {
  if command -v openssl >/dev/null 2>&1; then printf '%s' "$1" | openssl dgst -sha256 | sed 's/^.*= *//'
  else printf '%s' "$1" | sha256sum | cut -d' ' -f1; fi
}

TAB=$'\t'

lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

# ---------------------------------------------------------------------------------------------
# Grants

grant_json() { printf '{"name":%s,"path":%s,"mode":"%s"}' "$(clank_json_str "$1")" "$(clank_json_str "$3")" "$2"; }

grants_json() {
  local out="" sep="" name mode path
  if [ -f "$CLANK_GRANTS" ]; then
    while IFS=$'\t' read -r name mode path; do
      [ -n "$name" ] || continue
      out="$out$sep$(grant_json "$name" "$mode" "$path")"
      sep=","
    done < "$CLANK_GRANTS"
  fi
  printf '[%s]' "$out"
}

# The grant's line fields, by exact name: "mode<TAB>path", or nothing.
grant_find() {
  [ -f "$CLANK_GRANTS" ] || return 0
  awk -F'\t' -v n="$1" '$1 == n { print $2 "\t" $3; exit }' "$CLANK_GRANTS"
}

name_taken() {
  [ -f "$CLANK_GRANTS" ] || return 1
  awk -F'\t' -v n="$(lower "$1")" 'tolower($1) == n { f = 1 } END { exit !f }' "$CLANK_GRANTS"
}

path_taken() {
  [ -f "$CLANK_GRANTS" ] || return 1
  awk -F'\t' -v p="$(lower "$1")" 'tolower($3) == p { print $1; exit }' "$CLANK_GRANTS"
}

# Grants change one request at a time (launchd may run several at once).
LOCK="$CLANK_DATA/.grants.lock"
lock() {
  local i=0
  until mkdir "$LOCK" 2>/dev/null; do
    i=$((i + 1))
    [ $i -gt 100 ] && { log "taking a stale grants lock"; break; }
    sleep 0.1
  done
  trap 'rmdir "$LOCK" 2>/dev/null' EXIT
}

# Rewrites the grants through an awk program (given the name and mode as n and m), then the override.
grants_edit() {
  local tmp="$CLANK_GRANTS.tmp.$$"
  awk -F'\t' -v OFS='\t' -v n="$2" -v m="$3" "$1" "$CLANK_GRANTS" > "$tmp" && mv -f "$tmp" "$CLANK_GRANTS"
  clank_write_override
}

# Why a folder can't be shared (nothing when it can).
refused() {
  local p=$1 home=${HOME%/} data=${CLANK_DATA%/} rest vol
  case $p in
    /*) ;;
    *) echo "That isn't a folder path."; return ;;
  esac
  case $p in
    *[[:cntrl:]]*) echo "Folders whose names have control characters (tabs, new lines) can't be shared."; return ;;
    */./*|*/../*|*/.|*/..) echo "That isn't a folder path."; return ;;
  esac
  if [ "$p" = "$data" ] || [ "${p#"$data"/}" != "$p" ]; then echo "That's clank's own folder, so it can't be shared."; return; fi
  if [ "$p" = "$home/Library" ] || [ "${p#"$home"/Library/}" != "$p" ]; then echo "That folder belongs to macOS or to an app, so it can't be shared."; return; fi
  if [ "$p" = "$home" ] || [ "$p" = /Users ]; then echo "Your whole home folder can't be shared. Pick a folder inside it."; return; fi
  case $p in
    /Users/*/*)
      rest=${p#/Users/}; rest=${rest#*/}
      case $rest in Library|Library/*) echo "That folder belongs to macOS or to an app, so it can't be shared."; return ;; esac
      return ;;
    /Users/*) echo "A whole home folder can't be shared. Pick a folder inside it."; return ;;
    /Volumes/*/*)
      vol=${p#/Volumes/}; vol="/Volumes/${vol%%/*}"
      # The startup disk is in /Volumes too, as a link to /.
      if [ "$vol" -ef / ]; then echo "Only folders in your home folder or on an external disk can be shared."; fi
      return ;;
    /Volumes/*) echo "A whole disk can't be shared. Pick a folder on it."; return ;;
  esac
  echo "Only folders in your home folder or on an external disk can be shared (Docker Desktop shares those)."
}

new_name() {
  local base name n=2
  base=$(basename "$1")
  base=${base//[^A-Za-z0-9._-]/-}
  while :; do
    case $base in [.-]*) base=${base#?} ;; *) break ;; esac
  done
  [ -n "$base" ] || base=folder
  base=${base:0:48}
  name=$base
  while name_taken "$name"; do name="$base-$n"; n=$((n + 1)); done
  printf '%s' "$name"
}

# macOS's folder picker; prints the chosen path (nothing when cancelled). CLANK_TEST_PICKER, when set
# (even empty: a cancelled pick), stands in for it in mac/test-host.sh.
pick() {
  if [ -n "${CLANK_TEST_PICKER+set}" ]; then printf '%s' "$CLANK_TEST_PICKER"; return; fi
  local prompt="Share a folder with clank (read-only)"
  [ "$1" = rw ] && prompt="Share a folder with clank (it may change files in it)"
  /usr/bin/osascript -e 'on run argv' -e 'tell me to activate' \
    -e 'return POSIX path of (choose folder with prompt (item 1 of argv))' -e 'end run' "$prompt" 2>/dev/null
}

# On Linux (systemd runs this script, see linux/clank-linux.sh), linux/clank-host-linux.sh replaces
# the two Mac-only parts above: the folder picker and which folders may be shared.
# CLANK_HOST_OS lets the tests pick either set on any system.
if [ "${CLANK_HOST_OS:-$(uname -s)}" = Linux ]; then
  # shellcheck source=../linux/clank-host-linux.sh
  . "$HERE/../linux/clank-host-linux.sh"
fi

# ---------------------------------------------------------------------------------------------
# One request

RESTART=0

handle() {
  local method=$1 path=$2 body=$3 mode="" re name found p why taken
  re='"mode"[[:space:]]*:[[:space:]]*"(ro|rw)"'
  [[ $body =~ $re ]] && mode=${BASH_REMATCH[1]}

  if [ "$method" = GET ] && [ "$path" = /folders ]; then
    reply 200 "{\"folders\":$(grants_json)}"
    return
  fi
  if [ "$method" = POST ] && [ "$path" = /folders/pick ]; then
    [ -n "$mode" ] || { reply 400 "$(error_json "mode is ro or rw")"; return; }
    p=$(pick "$mode")
    if [ -z "$p" ]; then reply 200 '{"added":null,"restarting":false}'; return; fi
    while [ "$p" != / ] && [ "${p%/}" != "$p" ]; do p=${p%/}; done
    why=$(refused "$p")
    if [ -n "$why" ]; then log "refused $p ($why)"; reply 400 "$(error_json "$why")"; return; fi
    lock
    taken=$(path_taken "$p")
    if [ -n "$taken" ]; then reply 409 "$(error_json "That folder is already shared as $taken.")"; return; fi
    name=$(new_name "$p")
    printf '%s\t%s\t%s\n' "$name" "$mode" "$p" >> "$CLANK_GRANTS"
    chmod 600 "$CLANK_GRANTS"
    clank_write_override
    log "shared $p as $name ($mode)"
    RESTART=1
    reply 200 "{\"added\":$(grant_json "$name" "$mode" "$p"),\"restarting\":true}"
    return
  fi
  # Settings → Internet & sandbox → Resources: the agent's container's memory, CPUs and processes.
  # Kept in the .env (CLANK_MEM_LIMIT, CLANK_CPUS, CLANK_PIDS_LIMIT); clank.sh apply recreates it.
  if [ "$path" = /resources ]; then
    local memgb cpus_max mem cpus pids
    memgb=$(host_mem_gb); cpus_max=$(host_cpus)
    mem=$(clank_env_get CLANK_MEM_LIMIT); mem=${mem:-4g}
    cpus=$(clank_env_get CLANK_CPUS); cpus=${cpus:-2}
    pids=$(clank_env_get CLANK_PIDS_LIMIT); pids=${pids:-2048}
    case $method in
      GET) reply 200 "{\"mem\":\"$mem\",\"cpus\":\"$cpus\",\"pids\":\"$pids\",\"max\":{\"memGB\":$memgb,\"cpus\":$cpus_max}}"; return ;;
      PUT) ;;
      *) reply 405 "$(error_json "method not allowed")"; return ;;
    esac
    re='"mem"[[:space:]]*:[[:space:]]*"([0-9]{1,4})g"'
    if [[ $body =~ $re ]]; then mem="${BASH_REMATCH[1]}g"; elif [[ $body == *'"mem"'* ]]; then mem=bad; fi
    re='"cpus"[[:space:]]*:[[:space:]]*"?([0-9]{1,3}(\.[0-9])?)"?'
    if [[ $body =~ $re ]]; then cpus=${BASH_REMATCH[1]}; elif [[ $body == *'"cpus"'* ]]; then cpus=bad; fi
    re='"pids"[[:space:]]*:[[:space:]]*"?([0-9]{3,5})"?'
    if [[ $body =~ $re ]]; then pids=${BASH_REMATCH[1]}; elif [[ $body == *'"pids"'* ]]; then pids=bad; fi
    if [ "$mem" = bad ] || [ "${mem%g}" -lt 1 ] || [ "${mem%g}" -gt "$memgb" ]; then
      reply 400 "$(error_json "Memory: whole gigabytes from 1g to ${memgb}g (this computer has $memgb GB)")"; return
    fi
    # Tenths of a CPU, as integers (bash has no decimals).
    local tenths=${cpus%.*}0
    [ "$cpus" != "${cpus%.*}" ] && tenths=$(( ${cpus%.*} * 10 + ${cpus#*.} ))
    if [ "$cpus" = bad ] || [ "$tenths" -lt 5 ] || [ "$tenths" -gt $((cpus_max * 10)) ]; then
      reply 400 "$(error_json "CPUs: from 0.5 to $cpus_max (this computer has $cpus_max)")"; return
    fi
    if [ "$pids" = bad ] || [ "$pids" -lt 128 ] || [ "$pids" -gt 16384 ]; then
      reply 400 "$(error_json "Processes: from 128 to 16384")"; return
    fi
    lock
    clank_env_set CLANK_MEM_LIMIT "$mem"
    clank_env_set CLANK_CPUS "$cpus"
    clank_env_set CLANK_PIDS_LIMIT "$pids"
    log "resources: memory $mem, CPUs $cpus, processes $pids"
    RESTART=1
    reply 200 "{\"mem\":\"$mem\",\"cpus\":\"$cpus\",\"pids\":\"$pids\",\"max\":{\"memGB\":$memgb,\"cpus\":$cpus_max},\"restarting\":true}"
    return
  fi
  re='^/folders/([A-Za-z0-9._-]{1,64})$'
  if [[ $path =~ $re ]]; then
    name=${BASH_REMATCH[1]}
    lock
    found=$(grant_find "$name")
    [ -n "$found" ] || { reply 404 "$(error_json "No such folder")"; return; }
    case $method in
      DELETE)
        grants_edit '$1 != n' "$name" ""
        log "stopped sharing ${found#*"$TAB"}"
        RESTART=1
        reply 200 '{"restarting":true}' ;;
      PUT)
        [ -n "$mode" ] || { reply 400 "$(error_json "mode is ro or rw")"; return; }
        grants_edit '{ if ($1 == n) $2 = m; print }' "$name" "$mode"
        log "${found#*"$TAB"} is now $mode"
        RESTART=1
        reply 200 '{"restarting":true}' ;;
      *) reply 405 "$(error_json "method not allowed")" ;;
    esac
    return
  fi
  reply 404 "$(error_json "not found")"
}

main() {
  local token line method rest path auth="" len=0 h key val i=0 given="" body=""
  token=$(clank_env_get CLANK_HOST_TOKEN)

  IFS= read -r -t 10 line || return 0
  line=${line%$'\r'}
  [ ${#line} -le 2048 ] || return 0
  method=${line%% *}; rest=${line#* }; path=${rest%% *}
  [ "$method" != "$line" ] && [ "$path" != "$rest" ] || return 0

  while [ $i -lt 64 ]; do
    IFS= read -r -t 10 h || break
    h=${h%$'\r'}
    [ -n "$h" ] || break
    key=$(lower "${h%%:*}")
    val=${h#*:}
    while [ "${val# }" != "$val" ]; do val=${val# }; done
    case $key in
      authorization) auth=$val ;;
      content-length) len=$val ;;
    esac
    i=$((i + 1))
  done
  case $len in ''|*[!0-9]*) len=0 ;; esac
  if [ "$len" -gt 0 ] && [ "$len" -le 4096 ]; then IFS= read -r -t 10 -d '' -n "$len" body || true; fi

  if [ -z "$token" ]; then reply 500 "$(error_json "clank isn't set up yet")"; return; fi
  case $auth in "Bearer "*) given=${auth#Bearer } ;; esac
  # Compared as hashes, so the time taken says nothing about the token.
  if [ -z "$given" ] || [ "$(digest "$given")" != "$(digest "$token")" ]; then reply 401 '{"error":"unauthorized"}'; return; fi

  handle "$method" "$path" "$body"
}

main
if [ "$RESTART" = 1 ] && [ -z "${CLANK_TEST_NO_APPLY:-}" ]; then
  # After the reply has gone out: recreating the gateway cuts its connections. launchd leaves it
  # running (AbandonProcessGroup).
  exec >&- <&-
  nohup /bin/bash "$HERE/clank.sh" apply >/dev/null 2>>"$CLANK_DATA/host.log" &
fi
exit 0
