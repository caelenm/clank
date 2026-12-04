#!/bin/bash
# Tests for the host helper on Linux: mac/clank-host.sh with linux/clank-host-linux.sh's folder
# rules. As in mac/test-host.sh (which runs the shared parts with the Mac rules), requests go in on
# stdin as systemd would send them, the folder chooser is stood in for, and nothing is restarted.
#
#   bash linux/test-host.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd -P)
HOST="$HERE/../mac/clank-host.sh"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
export HOME=/home/tester CLANK_DATA="$T/data" CLANK_TEST_NO_APPLY=1 CLANK_HOST_OS=Linux
# Never the real folder picker (it would wait for a click): every request gets a stand-in.
export CLANK_TEST_PICKER=
TOKEN=test-token-456
mkdir -p "$CLANK_DATA"
printf 'CLANK_HOST_TOKEN=%s\nCLANK_HOST_PORT=8518\n' "$TOKEN" > "$CLANK_DATA/.env"

failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }

request() {
  local method=$1 path=$2 body=${3:-} auth=${4-Bearer $TOKEN} out
  out=$(
    {
      printf '%s %s HTTP/1.1\r\nHost: host.docker.internal:8518\r\n' "$method" "$path"
      [ -n "$auth" ] && printf 'Authorization: %s\r\n' "$auth"
      [ -n "$body" ] && printf 'Content-Type: application/json\r\nContent-Length: %s\r\n' "${#body}"
      printf '\r\n%s' "$body"
    } | bash "$HOST"
  )
  STATUS=$(printf '%s' "$out" | head -n 1 | cut -d' ' -f2)
  BODY=${out#*$'\r\n\r\n'}
}
expect() {
  if [ "$STATUS" = "$1" ] && case $BODY in *"$2"*) true ;; *) false ;; esac; then pass "$3"; else fail "$3: got $STATUS $BODY"; fi
}
pick() { CLANK_TEST_PICKER=$1 request POST /folders/pick "{\"mode\":\"$2\"}"; }

echo "Auth (shared)"
request GET /folders "" ""; expect 401 unauthorized "no token: 401"
request GET /folders "" "Bearer wrong"; expect 401 unauthorized "wrong token: 401"

echo "Sharing"
pick "/home/tester/code/my proj/" rw; expect 200 '"added":{"name":"my-proj","path":"/home/tester/code/my proj","mode":"rw"}' "a folder in your home, rw"
pick "/media/tester/USB/photos" ro; expect 200 '"name":"photos"' "a folder on a removable disk (/media)"
pick "/run/media/tester/USB/music" ro; expect 200 '"name":"music"' "a folder on a removable disk (/run/media)"
pick "/mnt/data/projects" ro; expect 200 '"name":"projects"' "a folder on a mounted disk (/mnt)"
pick "/home/tester/notes/.drafts" ro; expect 200 '"name":"drafts"' "a hidden folder deeper down is fine"
pick "" rw; expect 200 '"added":null' "cancelled chooser: nothing added"

echo "Refused"
for p in / /home /home/tester /root /home/tester/.ssh /home/tester/.config/x /home/tester/.local/share/clank \
  /home/other/code /etc /usr/local /var/lib/docker /opt /media /media/tester /media/tester/USB /run/media/tester/USB \
  /mnt /mnt/data /proc/1 "$CLANK_DATA" "$CLANK_DATA/src" relative/path /home/tester/../tester/x; do
  pick "$p" rw
  if [ "$STATUS" = 400 ]; then pass "refused: $p"; else fail "not refused: $p ($STATUS $BODY)"; fi
done

echo "Links are judged by where they lead"
mkdir -p "$T/home"
ln -s /etc "$T/link-to-etc"
pick "$T/link-to-etc" rw
if [ "$STATUS" = 400 ]; then pass "a link to /etc is refused as /etc"; else fail "link: $STATUS $BODY"; fi

echo "The Compose override (shared)"
grep -q '"target":"/workspace/folders/photos","read_only":true' "$CLANK_DATA/folders.json" && pass "read-only mount" || fail "override: $(cat "$CLANK_DATA/folders.json")"

echo
[ $failures = 0 ] && echo "all passed" || echo "$failures failed"
[ $failures = 0 ]
