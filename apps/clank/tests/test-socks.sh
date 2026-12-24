#!/usr/bin/env bash
# The SOCKS5 setting against the real egress image: what goes through the proxy, what stays direct,
# and that nothing goes out directly when the proxy is missing or refuses.
#   EGRESS_IMAGE=clank-egress:local apps/clank/tests/test-socks.sh
# Its containers and networks are its own and removed at the end. Takes about 30 seconds.
set -u
export MSYS_NO_PATHCONV=1
IMAGE=${EGRESS_IMAGE:-clank-egress:local}
NODE=node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9
HERE="$(cd "$(dirname "$0")/.." && { pwd -W 2>/dev/null || pwd; })"
N=clank-sockstest
IN=198.51.100.0/25 OUT=198.51.100.128/25 # documentation addresses: public to the egress rules
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
is() { [ "$2" = "$3" ] && pass "$1" || fail "$1: expected '$3', got '$2'"; }
cleanup() {
  docker rm -f $N-web $N-socks $N-egress $N-client >/dev/null 2>&1
  docker volume rm $N >/dev/null 2>&1
  docker network rm $N-in $N-out >/dev/null 2>&1
}
trap cleanup EXIT
cleanup
set -e
docker network create --internal --subnet $IN $N-in >/dev/null
docker network create --subnet $OUT $N-out >/dev/null
docker volume create $N >/dev/null
docker run --rm -v $N:/egress $NODE chown 1000:1000 /egress
node_run() { docker run -d --init -v "$HERE:/w:ro" -w /w "$@"; }
node_run --name $N-web --network $N-out --network-alias site.test --network-alias searxng-web $NODE node tests/socks-e2e.mjs web >/dev/null
node_run --name $N-socks --network $N-out --network-alias socks.test $NODE node tests/socks-e2e.mjs socks >/dev/null
node_run --name $N-client --network $N-in --user 1000:1000 -v $N:/egress $NODE sleep 600 >/dev/null
docker create --init --name $N-egress --network $N-out --user 1000:1000 --read-only --tmpfs /tmp --cap-drop ALL \
  --security-opt no-new-privileges:true --memory 256m --pids-limit 128 -v $N:/etc/clank-egress:ro "$IMAGE" >/dev/null
docker network connect --alias clank-egress $N-in $N-egress
docker start $N-egress >/dev/null
set +e
ip_of() { docker inspect -f "{{(index .NetworkSettings.Networks \"$N-out\").IPAddress}}" "$1"; }
EGRESS_IP=$(ip_of $N-egress) SOCKS_IP=$(ip_of $N-socks)
get() { docker exec $N-client node tests/socks-e2e.mjs get "$1"; }
tunnel() { docker exec $N-client node tests/socks-e2e.mjs connect "$1"; }
hits() { docker logs $N-web 2>&1 | grep -c 'hit site.test'; }
write() { docker exec $N-client node tests/socks-e2e.mjs rules "{\"mode\":\"$1\",\"clients\":\"$IN\",\"socks\":$2}" || fail "writing the rules"; }
# Squid reloads within about a second of a change; wait for its own word on it.
rules() {
  local before; before=$(docker logs $N-egress 2>&1 | grep -c 'rules reloaded')
  write "$1" "$2"
  for _ in $(seq 1 40); do
    [ "$(docker logs $N-egress 2>&1 | grep -c 'rules reloaded')" -gt "$before" ] && { sleep 1; return; }
    sleep 0.25
  done
  fail "the rules were not reloaded"; docker logs --tail 10 $N-egress
}
on() { printf '{"enabled":true,"host":"socks.test","port":1080,"username":"me","password":"%s"}' "$1"; }

echo "1. Off"
rules on '{"enabled":false}'
is "public site is reached directly" "$(get http://site.test/)" "200 $EGRESS_IP"

echo "2. On"
rules on "$(on pw)"
is "http goes through the SOCKS5 proxy" "$(get http://site.test/)" "200 $SOCKS_IP"
is "https (a tunnel) goes through it" "$(tunnel site.test:443)" "200 $SOCKS_IP"
is "a host set in Settings (SearXNG) is still reached directly" "$(get http://searxng-web:8080/)" "200 $EGRESS_IP"
is "private addresses stay blocked" "$(get http://10.0.0.1/ | cut -c1-3)" 403
is "the agent can't use the SOCKS5 proxy itself" "$(get http://socks.test:1080/ | cut -c1-3)" 403
is "nor clank-socks" "$(get http://127.0.0.1:3129/ | cut -c1-3)" 403

echo "3. The proxy refuses or is down: nothing goes out"
before=$(hits)
# Only the password changes: Squid's rules stay as they are, and clank-socks reads it by itself.
write on "$(on no)"
is "wrong password: http fails, marked as the proxy's error" "$(get http://site.test/)" "502 ERR_CANNOT_FORWARD"
case "$(tunnel site.test:443)" in 50[234]*) pass "wrong password: https fails" ;; *) fail "wrong password: https" ;; esac
is "the site saw neither" "$(hits)" "$before"
write on "$(on pw)"
is "right password again: works at once" "$(tunnel site.test:443)" "200 $SOCKS_IP"
before=$(hits)
docker rm -f $N-socks >/dev/null
case "$(get http://site.test/)" in 50[234]*) pass "proxy down: http fails" ;; *) fail "proxy down: http" ;; esac
case "$(tunnel site.test:443)" in 50[234]*) pass "proxy down: https fails" ;; *) fail "proxy down: https" ;; esac
is "the site saw neither" "$(hits)" "$before"

echo "4. The Internet setting still decides"
rules off "$(on pw)"
is "internet off: refused by the rules" "$(tunnel site.test:443)" 403
rules on '{"enabled":false}'
is "off again: direct" "$(get http://site.test/)" "200 $EGRESS_IP"

[ $failures = 0 ] && echo "test-socks: all passed" || { echo "test-socks: $failures failed"; docker logs --tail 15 $N-egress; exit 1; }
