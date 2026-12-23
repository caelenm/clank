#!/usr/bin/env bash
# The Preview tab against the running test stack, with the real Chromium pack (test-official-packs.sh
# installs it; skipped without it): a dev server from start to stop, its page in the live view, a
# click that reaches it, DevTools closed to everyone but the gateway, and a shared page made whole.
set -u
export MSYS_NO_PATHCONV=1
SERVER=caelen-clank_server_1
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
api() { curl -s -X "$1" "$URL$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }
in_server() { docker exec "$SERVER" bash -c "$1"; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log($1)})"; }
DIR=/workspace/local/preview-test

in_server 'test -x /opt/packages/bin/chromium' || { echo "SKIP: the chromium pack isn't installed"; exit 0; }
in_server "rm -rf $DIR && mkdir -p $DIR/.claude"
docker exec -i "$SERVER" bash -c "cat > $DIR/s.js" <<'JS'
require("http").createServer((q, r) => { console.log(q.method, q.url); r.setHeader("content-type", "text/html"); r.end('<title>up</title><button style="position:fixed;inset:0" onclick="document.title=\'clicked\'">go</button>') }).listen(process.env.PORT)
JS
docker exec -i "$SERVER" bash -c "cat > $DIR/.claude/launch.json" <<'JS'
{ "version": "0.0.1", "configurations": [{ "name": "web", "runtimeExecutable": "node", "runtimeArgs": ["s.js"], "port": 8123 }] }
JS

echo "1. A dev server"
api GET "/clank/api/preview?dir=$DIR" | json 'j.configs.map(c=>c.name+":"+c.command).join()' | grep -qx 'web:node s.js' && pass "launch.json is offered" || fail "configs"
id=$(api POST /clank/api/preview/start "{\"dir\":\"$DIR\",\"name\":\"web\"}" | json 'j.server?.id ?? j.error')
for _ in $(seq 1 40); do st=$(api GET "/clank/api/preview?dir=$DIR" | json 'j.servers.find(s=>s.here)?.url'); [ "$st" != undefined ] && break; sleep 0.5; done
[ "$st" = http://localhost:8123/ ] && pass "it is up at $st" || fail "server: $id $st"
[ "$(api GET "/clank/api/preview?dir=/etc" | json 'j.error')" = "Not a project folder" ] && pass "and only in project folders" || fail "a folder outside the workspace"

echo "2. Its page, live"
target=$(api POST /clank/api/browser/open "{\"url\":\"$st\"}" | json 'j.target ?? j.error')
seen=$(node -e '
const [url, target] = process.argv.slice(1)
const H = { "x-clank": "1", "content-type": "application/json" }
setTimeout(() => (console.log("timeout"), process.exit()), 15000)
const res = await fetch(`${url}/clank/api/browser/stream?target=${target}`)
let buf = "", view, frame = false, sent = false
for await (const c of res.body) {
  buf += Buffer.from(c)
  for (let i; (i = buf.indexOf("\n\n")) >= 0; buf = buf.slice(i + 2)) {
    const [e, d] = buf.slice(0, i).split("\n")
    if (e === "event: view") view = JSON.parse(d.slice(6)).id
    if (e === "event: frame") frame = true
    if (frame && !sent) { sent = true; await fetch(`${url}/clank/api/browser/input`, { method: "POST", headers: H, body: JSON.stringify({ view, events: [{ t: "mouse", type: "down", x: 50, y: 50, button: "left", buttons: 1, clicks: 1 }, { t: "mouse", type: "up", x: 50, y: 50, button: "left", clicks: 1 }] }) }) }
    if (e === "event: page" && JSON.parse(d.slice(6)).title === "clicked") { console.log("clicked"); process.exit() }
  }
}' --input-type=module "$URL" "$target")
[ "$seen" = clicked ] && pass "pictures come, and a click reaches the page" || fail "live view: $seen ($target)"
api GET "/clank/api/preview/logs?id=$id" | json 'j.log' | grep -q 'GET /' && pass "the server's output" || fail "logs"
docker exec caelen-clank_mcp_1 curl -s -m 4 --noproxy '*' -o /dev/null "http://$SERVER:9222/json/version" && fail "the mcp container reaches DevTools" || pass "DevTools answers only the gateway"

echo "3. Stop"
api POST /clank/api/preview/stop "{\"id\":\"$id\"}" >/dev/null
in_server 'curl -s -m 2 -o /dev/null http://localhost:8123/' && fail "still up" || pass "it is gone, with everything it started"

echo "4. A shared web page"
docker exec -i "$SERVER" bash -c "cat > $DIR/index.html" <<'JS'
<!doctype html><script type="module" src="a.js"></script>
JS
in_server "echo 'import \"./b.js\"' > $DIR/a.js; echo 'document.title = 1' > $DIR/b.js"
out=$(in_server "printf '%s\n' '{\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"share_file\",\"arguments\":{\"path\":\"$DIR/index.html\"}}}' | (cat; sleep 3) | node /opt/clank/clank-mcp.mjs")
shared=$(echo "$out" | json 'j.result.structuredContent.path')
in_server "grep -q clank-module-1 '$shared' && ! grep -q 'a.js' '$shared'" && pass "carries its modules with it" || fail "share: $out"
frame=$(curl -s "$URL/clank/api/files/view?path=$shared" | grep -o '/clank/api/files/run?id=[a-z0-9-]*')
csp=$(curl -s -D- -o /dev/null "$URL$frame" | tr -d '\r' | sed -n 's/^content-security-policy: //Ip')
case "$csp" in "sandbox allow-scripts"*"default-src 'none'"*) pass "runs in a sandbox with no network" ;; *) fail "policy: $csp" ;; esac
[ "$(curl -s -o /dev/null -w '%{http_code}' "$URL$frame")" = 404 ] && pass "and only inside clank's frame, once" || fail "the page opened twice"

in_server "rm -rf $DIR '$shared'"
echo
[ "$failures" = 0 ] && echo "All preview checks passed." || echo "$failures check(s) failed."
exit $((failures > 0))
