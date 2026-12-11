#!/usr/bin/env bash
# Context trimming (patches/0007) and the default chat model, against the running test stack:
#   - the gateway writes the strategy file the server reads, listing self-hosted endpoints
#   - a long chat on a self-hosted endpoint is trimmed before it fills the window: the newest
#     message is always there, and so is the first request
#   - between trims the start of the prompt is the same, byte for byte
#   - context_recall finds a message that was trimmed away
#   - in trim mode, compacting writes its summary without a model call
#   - on a remote endpoint (Automatic) nothing is trimmed
#   - the default chat model is saved apart from the code one, which stays opencode's own
set -u
P=caelen-clank
SERVER=${P}_server_1
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
LLM=$(docker ps -q --filter "label=com.docker.compose.project=$P" --filter "label=com.docker.compose.service=llm" | head -1)
WINDOW=32000
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
api() { curl -s -X "$1" "$URL$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log($1)})"; }
endpoint() { # hosting
  api PUT /clank/api/endpoints "{\"endpoints\":[{\"id\":\"clank\",\"name\":\"Mock\",\"baseURL\":\"http://llm:11500/v1\",\"hosting\":\"$1\",\"models\":[{\"id\":\"mock-free\",\"context\":$WINDOW},{\"id\":\"mock-priced\",\"context\":$WINDOW}]}],\"defaultModel\":\"clank/mock-priced\",\"chatModel\":\"clank/mock-free\",\"smallModel\":\"clank/mock-free\"}" >/dev/null
}
new_chat() { api POST /api/session '{"location":{"directory":"/workspace/.chats"},"agent":"chat_offline","model":{"id":"mock-free","providerID":"clank"},"metadata":{"clankSurface":"chat"}}' | json '(j.data ?? j).id'; }
prompt() { api POST "/api/session/$1/prompt" "$(node -e 'console.log(JSON.stringify({text: process.argv[1]}))' "$2")" >/dev/null; }
# Waits until the session has $2 finished replies.
replies() {
  for _ in $(seq 1 90); do
    n=$(api GET "/api/session/$1/message?type=assistant&limit=200&order=asc" | json 'j.data.filter(m=>m.finish && m.finish!=="tool-calls").length')
    [ "${n:-0}" -ge "$2" ] && return 0
    sleep 1
  done
  return 1
}
# A turn of about 2,300 tokens: a marker, then filler that no prompt of this test repeats.
turn_text() { node -e 'const i=process.argv[1];console.log(`marker-${i}x `+Array.from({length:900},(_,k)=>`filler${k%37}`).join(" "))' "$1"; }
requests() { docker exec "$LLM" cat /tmp/requests.jsonl 2>/dev/null; }
clear_requests() { docker exec "$LLM" sh -c ': > /tmp/requests.jsonl'; }
# Facts about the agent's requests (those with tools; titles have none), one JSON line each.
facts() {
  requests | node -e '
    const lines = require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean).map(JSON.parse)
    const text = (c) => typeof c === "string" ? c : (c ?? []).map((p) => p.text ?? "").join("")
    for (const { body } of lines) {
      if (!(body.tools ?? []).length) continue
      const users = body.messages.filter((m) => m.role === "user").map((m) => text(m.content))
      console.log(JSON.stringify({
        size: JSON.stringify(body.messages).length,
        trimmed: users.some((u) => u.includes("[Context trimmed:")),
        original: users.some((u) => u.includes("Original request: marker-1x")),
        markers: users.flatMap((u) => [...u.matchAll(/^marker-(\d+)x/gm)].map((m) => Number(m[1]))),
        last: (users.at(-1).match(/marker-(\d+)x/) ?? [])[1],
        recall: body.tools.some((t) => t.function?.name === "context_recall"),
        messages: body.messages,
      }))
    }'
}

[ -n "$LLM" ] || { echo "the test stack isn't running (dev/test-stack.sh up)"; exit 1; }

echo "1. Settings: chat and code defaults, and the strategy file"
api PUT /clank/api/compaction '{"strategy":"auto"}' >/dev/null
endpoint self
s=$(api GET /clank/api/settings)
[ "$(echo "$s" | json 'j.chatModel')" = clank/mock-free ] && [ "$(echo "$s" | json 'j.defaultModel')" = clank/mock-priced ] && pass "chat and code defaults are saved apart" || fail "settings: $(echo "$s" | json 'JSON.stringify({d:j.defaultModel,c:j.chatModel})')"
model=$(docker exec "$SERVER" sh -c 'cat /config/opencode/opencode.json' | json 'j.model')
[ "$model" = clank/mock-priced ] && pass "opencode's own model is the code default" || fail "opencode.json model: $model"
file=$(docker exec "$SERVER" sh -c 'cat "$OPENCODE_CONTEXT_TRIM_FILE"' 2>&1)
[ "$file" = '{"strategy":"auto","local":["clank"]}' ] && pass "the server reads the strategy: $file" || fail "strategy file: $file"

echo "2. A long chat on a self-hosted endpoint"
clear_requests
sid=$(new_chat)
for i in $(seq 1 16); do
  prompt "$sid" "$(turn_text "$i")"
  replies "$sid" "$i" || { fail "no reply to turn $i"; break; }
done
facts > /tmp/trim-facts.jsonl
node - /tmp/trim-facts.jsonl "$WINDOW" <<'EOF' > /tmp/trim-report.txt
const [file, window] = [process.argv[2], Number(process.argv[3])]
const all = require("fs").readFileSync(file, "utf8").split("\n").filter(Boolean).map(JSON.parse)
const out = (ok, msg) => console.log(`${ok ? "PASS" : "FAIL"} ${msg}`)
const first = all.findIndex((r) => r.trimmed)
out(all.length >= 16, `${all.length} requests to the model`)
out(first > 0 && all.slice(0, first).every((r, i) => r.markers.length === i + 1), `whole until it filled up (first trimmed request: #${first + 1})`)
out(all.every((r, i) => Number(r.last) === i + 1), "the newest message is in every request")
out(all.slice(first).every((r) => r.trimmed && r.original), "after that, every request says so and keeps the first request")
const limit = window * 3.5 * 0.6
out(all.slice(first).every((r) => r.size < limit), `and stays under 60% of the window (largest ${Math.max(...all.slice(first).map((r) => r.size))} of ${Math.round(limit)} bytes)`)
out(all.every((r) => r.recall), "context_recall is offered")
// Consecutive trimmed requests with the same boundary: the earlier one is a prefix of the later.
let same = 0, moved = 0, broken = 0
for (let i = first; i + 1 < all.length; i++) {
  const [a, b] = [all[i], all[i + 1]]
  const prefix = JSON.stringify(b.messages.slice(0, a.messages.length)) === JSON.stringify(a.messages)
  if (b.markers[0] !== a.markers[0]) moved++
  else if (prefix) same++
  else broken++
}
out(same > 0 && broken === 0, `between trims the prompt only grows at the end (${same} requests reused the prefix, ${moved} re-trimmed, ${broken} changed it)`)
EOF
while read -r line; do case $line in PASS*) pass "${line#PASS }" ;; *) fail "${line#FAIL }" ;; esac; done < /tmp/trim-report.txt

echo "3. context_recall finds what was trimmed"
prompt "$sid" '#tool context_recall {"query":"marker-2x"}'
replies "$sid" 17 || fail "no reply to the recall"
out=$(api GET "/api/session/$sid/message?type=assistant&limit=200&order=asc" | json 'JSON.stringify(j.data.flatMap(m=>m.content).filter(p=>p.type==="tool"&&p.name==="context_recall").map(p=>p.state))')
echo "$out" | grep -q 'marker-2x filler' && pass "it returns the trimmed turn" || fail "recall: ${out:0:400}"

echo "4. Compacting in trim mode makes no model call"
clear_requests
api POST "/api/session/$sid/compact" '{}' >/dev/null
for _ in $(seq 1 30); do
  summary=$(api GET "/api/session/$sid/message?type=compaction&limit=5&order=desc" | json '(j.data[0]?.status==="completed" && j.data[0].summary) || ""')
  [ -n "$summary" ] && break
  sleep 1
done
echo "$summary" | grep -q "Written without a model call" && echo "$summary" | grep -q "Original request: marker-1x" && pass "the summary is the digest" || fail "summary: ${summary:0:300}"
calls=$(requests | grep -c . || true)
[ "${calls:-0}" = 0 ] && pass "and the mock model got no request" || fail "the model got $calls request(s)"

echo "5. A remote endpoint (Automatic): nothing is trimmed"
endpoint remote
file=$(docker exec "$SERVER" sh -c 'cat "$OPENCODE_CONTEXT_TRIM_FILE"')
[ "$file" = '{"strategy":"auto","local":[]}' ] && pass "no self-hosted endpoints listed" || fail "strategy file: $file"
clear_requests
sid=$(new_chat)
for i in $(seq 1 9); do prompt "$sid" "$(turn_text "$i")"; replies "$sid" "$i" || { fail "no reply to turn $i"; break; }; done
last=$(facts | tail -1 | json 'JSON.stringify({t:j.trimmed,n:j.markers.length})')
[ "$last" = '{"t":false,"n":9}' ] && pass "the 9th request has all 9 turns" || fail "remote: $last"

endpoint self
echo
[ "$failures" = 0 ] && echo "all passed" || echo "$failures failed"
exit "$failures"
