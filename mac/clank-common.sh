# Shared by clank.sh and clank-host.sh (sourced), on a Mac and on Linux (linux/ adds the Linux
# parts). Written for macOS's own /bin/bash (3.2).

if [ -z "${CLANK_DATA:-}" ]; then
  if [ "$(uname -s)" = Linux ]; then CLANK_DATA="${XDG_DATA_HOME:-$HOME/.local/share}/clank"
  else CLANK_DATA="$HOME/Library/Application Support/Clank"; fi
fi
CLANK_ENV="$CLANK_DATA/.env"
# The Compose override that mounts the folders you shared (written from the grants below).
CLANK_FOLDERS="$CLANK_DATA/folders.json"
# One line per shared folder: name<TAB>ro|rw<TAB>path (paths with control characters are refused).
CLANK_GRANTS="$CLANK_DATA/folders-granted.tsv"

clank_mkdata() {
  mkdir -p "$CLANK_DATA"
  chmod 700 "$CLANK_DATA"
}

# The value of KEY in the .env (empty when unset).
clank_env_get() {
  [ -f "$CLANK_ENV" ] || return 0
  sed -n "s/^$1=//p" "$CLANK_ENV" | tail -n 1
}

# Sets KEY=VALUE in the .env, readable only by you: it holds the server password and the host
# helper's token.
clank_env_set() {
  clank_mkdata
  local tmp="$CLANK_ENV.tmp.$$"
  (
    umask 077
    if [ -f "$CLANK_ENV" ]; then grep -v "^$1=" "$CLANK_ENV" || true; fi
    printf '%s=%s\n' "$1" "$2"
  ) > "$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$CLANK_ENV"
}

clank_secret() {
  head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n'
}

# A JSON string, quoted.
clank_json_str() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  printf '"%s"' "$s"
}

# The Compose override that mounts your shared folders: rw or ro in the server, always ro in the
# gateway (it lists and serves files; it never writes them). JSON is valid YAML, and needs no
# quoting rules for paths.
clank_write_override() {
  clank_mkdata
  local server="" gateway="" sep="" name mode path ro src t
  if [ -f "$CLANK_GRANTS" ]; then
    while IFS=$'\t' read -r name mode path; do
      [ -n "$name" ] || continue
      ro=true
      [ "$mode" = rw ] && ro=false
      src=$(clank_json_str "$path")
      t="\"/workspace/folders/$name\""
      server="$server$sep{\"type\":\"bind\",\"source\":$src,\"target\":$t,\"read_only\":$ro,\"bind\":{\"create_host_path\":false}}"
      gateway="$gateway$sep{\"type\":\"bind\",\"source\":$src,\"target\":$t,\"read_only\":true,\"bind\":{\"create_host_path\":false}}"
      sep=","
    done < "$CLANK_GRANTS"
  fi
  local tmp="$CLANK_FOLDERS.tmp.$$"
  if [ -n "$server" ]; then
    printf '{"services":{"server":{"volumes":[%s]},"gateway":{"volumes":[%s]}}}\n' "$server" "$gateway" > "$tmp"
  else
    printf '{"services":{}}\n' > "$tmp"
  fi
  mv -f "$tmp" "$CLANK_FOLDERS"
}
