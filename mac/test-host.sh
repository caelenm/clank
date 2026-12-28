#!/bin/bash
# Tests for the host helper (clank-host.sh) and the folders override, without a Mac: requests go in
# on stdin as launchd would send them, the folder picker is stood in for (CLANK_TEST_PICKER), and
# nothing is restarted (CLANK_TEST_NO_APPLY). Runs under bash 3.2 (macOS) and later.
#
#   bash mac/test-host.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd -P)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
# The Mac rules, on whatever system runs the tests (linux/test-host.sh has the Linux ones).
export HOME=/Users/tester CLANK_DATA="$T/data" CLANK_TEST_NO_APPLY=1 CLANK_HOST_OS=Darwin
# Never the real folder picker (it would wait for a click): every request gets a stand-in.
export CLANK_TEST_PICKER=
TOKEN=test-token-123
mkdir -p "$CLANK_DATA"
printf 'CLANK_HOST_TOKEN=%s\nCLANK_HOST_PORT=8518\n' "$TOKEN" > "$CLANK_DATA/.env"

failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }

# request METHOD PATH [BODY] [AUTH]: sets STATUS and BODY
request() {
  local method=$1 path=$2 body=${3:-} auth=${4-Bearer $TOKEN} out
  out=$(
    {
      printf '%s %s HTTP/1.1\r\nHost: host.docker.internal:8518\r\n' "$method" "$path"
      [ -n "$auth" ] && printf 'Authorization: %s\r\n' "$auth"
      [ -n "$body" ] && printf 'Content-Type: application/json\r\nContent-Length: %s\r\n' "${#body}"
      printf '\r\n%s' "$body"
    } | bash "$HERE/clank-host.sh"
  )
  STATUS=$(printf '%s' "$out" | head -n 1 | cut -d' ' -f2)
  BODY=${out#*$'\r\n\r\n'}
}
expect() { # status substring description
  if [ "$STATUS" = "$1" ] && case $BODY in *"$2"*) true ;; *) false ;; esac; then pass "$3"; else fail "$3: got $STATUS $BODY"; fi
}
pick() { # path mode
  CLANK_TEST_PICKER=$1 request POST /folders/pick "{\"mode\":\"$2\"}"
}
json_ok() {
  if command -v python3 >/dev/null 2>&1; then python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$1"
  elif command -v node >/dev/null 2>&1; then node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$1"
  else return 0; fi
}

echo "Auth"
request GET /folders "" ""; expect 401 unauthorized "no token: 401"
request GET /folders "" "Bearer wrong"; expect 401 unauthorized "wrong token: 401"
request GET /folders "" "Basic $TOKEN"; expect 401 unauthorized "not a bearer token: 401"

echo "Sharing"
request GET /folders; expect 200 '{"folders":[]}' "no folders yet"
pick "/Users/tester/code/my proj/" rw; expect 200 '"added":{"name":"my-proj","path":"/Users/tester/code/my proj","mode":"rw"},"restarting":true' "picked folder is shared rw, named from its last part"
pick "/Users/tester/code/my proj" ro; expect 409 "already shared as my-proj" "the same folder twice: 409"
pick "/Users/tester/other/My Proj" ro; expect 200 '"name":"My-Proj-2"' "names stay unique (case-insensitively)"
pick '/Users/tester/a"b\c' ro; expect 200 '"path":"/Users/tester/a\"b\\c"' "quotes and backslashes are escaped"
pick "/Volumes/USB/photos" ro; expect 200 '"name":"photos"' "a folder on an external disk"
pick "/Users/tester/.hidden" ro; expect 200 '"name":"hidden"' "leading dots dropped from the name"
pick "" rw; expect 200 '"added":null,"restarting":false' "cancelled picker: nothing added"
request POST /folders/pick '{"mode":"x"}'; expect 400 "mode is ro or rw" "bad mode: 400"

echo "Refused"
for p in / /Users /Users/tester /Users/tester/Library /Users/tester/Library/Mobile\ Documents/x /Users/other/Library/x \
  /Users/someone /Applications/Foo.app /System/Library /usr/local /private/etc /Volumes /Volumes/USB "$CLANK_DATA" "$CLANK_DATA/src" \
  relative/path /Users/tester/../tester/x "$(printf '/Users/tester/tab\there')"; do
  pick "$p" rw
  if [ "$STATUS" = 400 ]; then pass "refused: $p"; else fail "not refused: $p ($STATUS $BODY)"; fi
done

echo "Changing and removing"
request PUT /folders/my-proj '{"mode":"ro"}'; expect 200 '"restarting":true' "PUT mode"
request GET /folders; expect 200 '{"name":"my-proj","path":"/Users/tester/code/my proj","mode":"ro"}' "now read-only"
request PUT /folders/my-proj '{"mode":"rx"}'; expect 400 "mode is ro or rw" "PUT bad mode: 400"
request PUT /folders/nope '{"mode":"ro"}'; expect 404 "No such folder" "PUT unknown folder: 404"
request PATCH /folders/my-proj '{"mode":"ro"}'; expect 405 "method not allowed" "PATCH: 405"
request DELETE /folders/my-proj; expect 200 '"restarting":true' "DELETE"
request DELETE /folders/my-proj; expect 404 "No such folder" "DELETE again: 404"
request GET /folders/../.env; expect 404 "not found" "no other paths"
request GET /nope; expect 404 "not found" "unknown path: 404"

echo "The Compose override"
O="$CLANK_DATA/folders.json"
if json_ok "$O"; then pass "folders.json is valid JSON"; else fail "folders.json isn't JSON: $(cat "$O")"; fi
grep -q '"target":"/workspace/folders/My-Proj-2","read_only":true' "$O" && pass "read-only folder mounted read-only" || fail "ro mount: $(cat "$O")"
grep -q 'my proj' "$O" && fail "a removed folder is still mounted" || pass "removed folder unmounted"
[ "$(grep -o '"gateway":{"volumes":\[' "$O" | wc -l | tr -d ' ')" = 1 ] && pass "the gateway gets the folders too" || fail "gateway mounts: $(cat "$O")"
case $(cat "$O") in *'"source":"/Users/tester/a\"b\\c"'*) pass "paths escaped in the override" ;; *) fail "escaping: $(cat "$O")" ;; esac
for name in My-Proj-2 a-b-c photos hidden; do request DELETE "/folders/$name" >/dev/null; done
[ "$(cat "$O")" = '{"services":{}}' ] && pass "no folders: an empty override" || fail "empty override: $(cat "$O")"

echo "Resources"
export CLANK_TEST_MEM_GB=16 CLANK_TEST_CPUS=8
request GET /resources; expect 200 '"mem":"4g","cpus":"2","pids":"2048","max":{"memGB":16,"cpus":8}' "defaults, and this computer's size"
request PUT /resources '{"mem":"6g","cpus":"1.5","pids":"1024"}'; expect 200 '"restarting":true' "PUT resources"
grep -q '^CLANK_MEM_LIMIT=6g$' "$CLANK_DATA/.env" && grep -q '^CLANK_CPUS=1.5$' "$CLANK_DATA/.env" && grep -q '^CLANK_PIDS_LIMIT=1024$' "$CLANK_DATA/.env" && pass "written to the .env" || fail ".env: $(cat "$CLANK_DATA/.env")"
request GET /resources; expect 200 '"mem":"6g","cpus":"1.5","pids":"1024"' "read back"
request PUT /resources '{"mem":"32g"}'; expect 400 "this computer has 16 GB" "more memory than the computer has: 400"
request PUT /resources '{"mem":"0g"}'; expect 400 "Memory" "no memory: 400"
request PUT /resources '{"mem":"6"}'; expect 400 "Memory" "memory without a unit: 400"
request PUT /resources '{"cpus":"9"}'; expect 400 "this computer has 8" "more CPUs than the computer has: 400"
request PUT /resources '{"cpus":"0.2"}'; expect 400 "CPUs" "too few CPUs: 400"
request PUT /resources '{"cpus":"x"}'; expect 400 "CPUs" "CPUs not a number: 400"
request PUT /resources '{"pids":"50000"}'; expect 400 "Processes" "too many processes: 400"
request PUT /resources '{"pids":"64"}'; expect 400 "Processes" "too few processes: 400"
request PUT /resources '{"cpus":4}'; expect 200 '"mem":"6g","cpus":"4","pids":"1024"' "one value alone keeps the others (numbers too)"
request POST /resources '{}'; expect 405 "method not allowed" "POST: 405"
grep -c '^CLANK_MEM_LIMIT=' "$CLANK_DATA/.env" | grep -qx 1 && pass "each key once in the .env" || fail ".env repeats keys: $(cat "$CLANK_DATA/.env")"
unset CLANK_TEST_MEM_GB CLANK_TEST_CPUS

echo "Bad requests"
out=$(printf 'garbage\r\n\r\n' | bash "$HERE/clank-host.sh"); [ -z "$out" ] && pass "not HTTP: no answer" || fail "garbage got: $out"
out=$(printf '' | bash "$HERE/clank-host.sh"); [ -z "$out" ] && pass "empty connection: no answer" || fail "empty got: $out"
[ "$(stat -c %a "$CLANK_DATA" 2>/dev/null || stat -f %Lp "$CLANK_DATA")" = 700 ] && pass "data folder is private (700)" || fail "data folder mode"

echo
[ $failures = 0 ] && echo "all passed" || echo "$failures failed"
[ $failures = 0 ]
