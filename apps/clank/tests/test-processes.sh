#!/usr/bin/env bash
# The container's process limit, against the running test stack: one browser however many ask for it,
# what a chat left running ends with the chat (and nothing else does), a command that hit the limit
# says so, and Storage deletes in a workspace the gateway can only read.
set -u
export MSYS_NO_PATHCONV=1
SERVER=${SERVER:-caelen-clank_server_1}
GATEWAY=${GATEWAY:-caelen-clank_gateway_1}
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
LLM=${LLM:-http://llm:11500/v1}
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
ok() { if [ "$1" = "$2" ]; then pass "$3"; else fail "$3: got '$1', not '$2'"; fi; }
api() { curl -s -X "$1" "$URL$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }
in_server() { docker exec "$SERVER" bash -c "$1"; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log($1)})"; }
# until <seconds> <command>: whether it came true in time
until_ok() { local n=$1; shift; for _ in $(seq "$n"); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done; return 1; }

api PUT /clank/api/endpoint "{\"name\":\"Mock\",\"baseURL\":\"$LLM\",\"hosting\":\"remote\",\"models\":[{\"id\":\"mock-priced\",\"context\":100000}],\"defaultModel\":\"mock-priced\",\"smallModel\":\"mock-priced\"}" >/dev/null
in_server 'rm -rf /workspace/local/procs /workspace/.worktrees/local/procs'
api POST /clank/api/workspace/init '{"name":"procs"}' >/dev/null
in_server 'cd /workspace/local/procs && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init'
chat() { api POST /api/session '{"location":{"directory":"/workspace/local/procs"},"agent":"build","model":{"id":"mock-priced","providerID":"clank"},"metadata":{"clankSurface":"code","clankMode":"auto"}}' | json 'j.data.id'; }
# say <session> <text>: sends it, and waits until the reply is done
finished() { api GET "/api/session/$1/message?limit=5&order=desc" | json '(m=>m.type==="assistant"&&m.finish&&m.finish!=="tool-calls"?"yes":"no")(j.data.find(x=>x.type==="assistant"||x.type==="user"))' | grep -q yes; }
say() { api POST "/api/session/$1/prompt" "$(node -e 'console.log(JSON.stringify({text:process.argv[1]}))' "$2")" >/dev/null; until_ok 40 finished "$1" || fail "no reply in $1"; }
results() { api GET "/api/session/$1/message?limit=50&order=asc" | json 'j.data.flatMap(m=>(m.content??[]).filter(p=>p.type==="tool").flatMap(p=>(p.state.content??[]).map(c=>c.text))).join("\n")'; }
allow() { api PUT /clank/api/sessions/"$1"/mode '{"mode":"auto"}' >/dev/null; }

echo "1. One browser"
docker exec -i "$SERVER" bash -s <<'S' >/tmp/clank-browsers.txt
mkdir -p /tmp/fake && cat > /tmp/fake/chrome <<'C'
#!/usr/local/bin/node
// Chromium's part: takes its time to open the port.
setTimeout(() => require("http").createServer((q, r) => r.end("{}")).on("error", () => {}).listen(9333, "127.0.0.1"), 1500); setInterval(() => {}, 1000)
C
chmod +x /tmp/fake/chrome
export CLANK_CHROME=/tmp/fake/chrome CLANK_BROWSER_PORT=9333 CLANK_BROWSER_DIR=/tmp/fake/run OPENCODE_SESSION_ID=ses_browsertest
count() { pgrep -f '^/usr/local/bin/node /tmp/fake/chrome' | wc -l; }
for _ in 1 2 3 4 5; do clank-browser start >/dev/null 2>&1 & done; wait
echo "started $(count)"
tr '\0' '\n' <"/proc/$(pgrep -of '^/usr/local/bin/node /tmp/fake/chrome')/environ" | grep -c OPENCODE_SESSION_ID
clank-browser stop; sleep 0.5; echo "stopped $(count)"
S
ok "$(tr '\n' ' ' </tmp/clank-browsers.txt)" "started 1 0 stopped 0 " "five starts at once make one, which isn't the chat's, and stop ends it"

echo "2. What a chat leaves running"
a=$(chat); allow "$a"
say "$a" 'Start things.
#tool shell {"command":"setsid sleep 98701 >/dev/null 2>&1 </dev/null & echo started"}'
# Not waited for: it runs until the chat is deleted.
api POST "/api/session/$a/prompt" '{"text":"And one that takes long.\n#tool shell {\"command\":\"sleep 98702\"}"}' >/dev/null
api POST /clank/api/preview/start '{"dir":"/workspace/local/procs","command":"sleep 98703"}' >/dev/null
alive() { in_server "pgrep -fx 'sleep $1'"; }
until_ok 10 alive 98702 || fail "the long command didn't start"
until_ok 10 alive 98703 || fail "the preview's server didn't start"
listed() { api GET /clank/api/processes | json "j.leftovers.some(l=>l.session==='$a'&&l.processes===1&&l.names[0]==='sleep')" | grep -q true; }
until_ok 20 listed && pass "is listed: one process, with its name" || fail "is listed: $(api GET /clank/api/processes)"
ok "$(api GET /clank/api/processes | json 'j.known&&j.used>0&&j.max>0')" true "with how many are in use"
api POST /clank/api/processes/clear '{}' >/dev/null
sleep 9
alive 98701 >/dev/null && alive 98702 >/dev/null && pass "nothing of a chat that is working is ended, nor is its running command one" || fail "a working chat's processes were ended"
api DELETE "/api/session/$a" >/dev/null
api POST /clank/api/processes/clear '{}' >/dev/null
ended() { ! alive 98701; }
until_ok 20 ended && pass "ends once the chat is deleted" || fail "still there after the chat was deleted"
alive 98703 >/dev/null && pass "the Preview tab's server stays" || fail "the Preview tab's server is gone"
id=$(api GET '/clank/api/preview?dir=/workspace/local/procs' | json 'j.servers.find(s=>s.here).id')
api POST /clank/api/preview/stop "{\"id\":\"$id\"}" >/dev/null
ok "$(api POST /clank/api/preview/stop "{\"id\":\"$id\"}" | json 'j.stopped')" "$id" "stopping one that is gone already is no error"

echo "3. A command that hits the limit"
b=$(chat); allow "$b"
say "$b" 'Fine.
#tool shell {"command":"echo plenty"}'
results "$b" | grep -q plenty && ! results "$b" | grep -q 'out of processes' && pass "one that doesn't says nothing about it" || fail "an ordinary command: $(results "$b" | head -c 300)"
limit=$(docker inspect -f '{{.HostConfig.PidsLimit}}' "$SERVER")
used=$(in_server 'cat /sys/fs/cgroup/pids.current')
trap 'docker update --pids-limit "$limit" "$SERVER" >/dev/null' EXIT
docker update --pids-limit $((used + 60)) "$SERVER" >/dev/null
say "$b" 'Now a lot.
#tool shell {"command":"python3 -c \"import threading,time\nfor _ in range(200): threading.Thread(target=time.sleep,args=(1,)).start()\" 2>/dev/null; true"}'
docker update --pids-limit "$limit" "$SERVER" >/dev/null
results "$b" | grep -q 'clank: the server is out of processes' && pass "one that does says so, though it printed nothing" || fail "no note: $(results "$b" | tail -c 400)"
api DELETE "/api/session/$b" >/dev/null

echo "4. A model that repeats itself"
c=$(chat); allow "$c"
again='#tool shell {"command":"cat /nowhere"}'
say "$c" "Look.
$again
$again
$again
$again
$again
$again
$again"
n=$(results "$c" | grep -c 'No such file')
last=$(api GET "/api/session/$c/message?limit=3&order=desc" | json 'j.data.find(m=>m.type==="assistant").content.map(p=>p.type).join()')
ok "$n $last" "5 text" "is stopped after five times the same, and answers instead"
docker exec caelen-clank-llm-1 grep -c 'was made 5 times with the same result' /tmp/requests.jsonl >/dev/null && pass "and is told why" || fail "the note didn't reach the model"
api DELETE "/api/session/$c" >/dev/null

echo "5. Storage, in a workspace the gateway can't write"
docker exec "$GATEWAY" node -e 'try{require("fs").writeFileSync("/workspace/x","");process.exit(1)}catch(e){process.exit(e.code==="EROFS"?0:1)}' && pass "the gateway can't write there" || fail "the gateway can write in the workspace"
in_server 'mkdir -p /workspace/shared && echo x > /workspace/shared/.index.jsonl && mkdir -p /workspace/shared/sub && echo y > /workspace/shared/sub/y'
api POST /clank/api/git/worktree '{"dir":"/workspace/local/procs","name":"gone"}' >/dev/null
ids=$(api GET /clank/api/storage | json 'JSON.stringify(j.objects.filter(o=>["shared","local/procs","local/procs · gone"].includes(o.name)).map(o=>o.id))')
r=$(api POST /clank/api/storage/delete "{\"ids\":$ids}")
ok "$(echo "$r" | json 'j.removed?.length+" "+j.failed?.length')" "3 0" "shared files, a repo and a worktree are deleted"
in_server 'mkdir -p ~/.cache/uv/x ~/.npm/y && head -c 5000 /dev/zero > ~/.cache/uv/x/f && echo z > ~/.npm/y/f'
ok "$(api GET /clank/api/storage | json 'j.objects.filter(o=>o.id==="cache:uv"&&o.size>=5000||o.id==="home:npm").length')" 2 "the tools' caches are listed, though only the server has them"
ok "$(api POST /clank/api/storage/delete '{"ids":["cache:uv","home:npm"]}' | json 'j.removed.length+" "+j.failed.length') $(in_server 'ls -d ~/.cache/uv ~/.npm 2>/dev/null | wc -l')" "2 0 0" "and deleted there"
ok "$(in_server 'ls -A /workspace/shared | wc -l; ls -d /workspace/local/procs /workspace/.worktrees/local/procs/gone 2>/dev/null | wc -l' | tr '\n' ' ')" "0 0 " "and are gone, but for the shared folder itself"

[ "$failures" = 0 ] && echo "All process checks passed." || echo "$failures check(s) failed."
[ "$failures" = 0 ]
