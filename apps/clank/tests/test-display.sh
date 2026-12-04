#!/usr/bin/env bash
# The Display panel, against a test stack whose server image was built with GUI_TEST=true
# (skipped otherwise):
#   - clank-display start gives the agent a screen (DISPLAY=:1) that xdotool and scrot can use
#   - the gateway serves noVNC under /display/ sandboxed, and its WebSocket reaches VNC
#   - a page from the display can't use clank's API (Origin "null" is refused there)
set -u
SERVER=caelen-clank_server_1
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
HOST=${URL#http://}
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
in_server() { docker exec "$SERVER" bash -lc "$1"; }

if ! in_server 'command -v Xvfb' >/dev/null 2>&1; then
  echo "The server image was built without GUI_TEST=true: skipping the display checks."
  exit 0
fi

echo "1. The agent's screen"
in_server 'clank-display start' >/dev/null
in_server 'clank-display status' | grep -q "Xvfb: running" && pass "Xvfb, Openbox, x11vnc and noVNC are up" || fail "$(in_server 'clank-display status')"
in_server 'export DISPLAY=:1; xdotool getdisplaygeometry' | grep -q "1280 800" && pass "xdotool sees a 1280x800 screen" || fail "xdotool"
in_server 'export DISPLAY=:1; rm -f /tmp/s.png; scrot /tmp/s.png && test -s /tmp/s.png' && pass "scrot takes a screenshot" || fail "scrot"

echo "2. Through the gateway"
[ "$(curl -s "$URL/clank/api/display")" = '{"running":true}' ] && pass "the gateway sees the display" || fail "display: $(curl -s "$URL/clank/api/display")"
headers=$(curl -s -D - -o /dev/null "$URL/display/vnc_lite.html")
echo "$headers" | grep -qi "^content-security-policy: sandbox allow-scripts" && pass "noVNC is served sandboxed" || fail "headers: $headers"
up=$(node -e "
const s = require('net').connect(${HOST##*:}, '${HOST%:*}', () => s.write('GET /display/websockify HTTP/1.1\r\nHost: clank.test\r\nOrigin: null\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: binary\r\n\r\n'))
s.once('data', (d) => { console.log(d.toString().split('\r\n')[0]); s.destroy() })
s.on('error', (e) => console.log('error', e.message))
setTimeout(() => { console.log('timeout'); process.exit() }, 4000)")
echo "$up" | grep -q " 101 " && pass "its WebSocket reaches VNC ($up)" || fail "websocket: $up"
code=$(curl -s -o /dev/null -w '%{http_code}' -X PUT "$URL/clank/api/egress" -H 'origin: null' -H 'x-clank: 1' -H 'content-type: application/json' -d '{"mode":"on"}')
[ "$code" = 403 ] && pass "a sandboxed page can't change Settings ($code)" || fail "Origin null got $code"

in_server 'clank-display stop' >/dev/null
sleep 1
[ "$(curl -s "$URL/clank/api/display")" = '{"running":false}' ] && pass "stopped: the Display button goes away" || fail "still running"

echo
[ "$failures" = 0 ] && echo "All display checks passed." || echo "$failures check(s) failed."
exit $((failures > 0))
