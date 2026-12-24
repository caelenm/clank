#!/usr/bin/env bash
# Context trimming (patches/0007) and the default chat model, against the running test stack:
#   - the gateway writes the file the server reads: a policy per endpoint, and which are self-hosted
#   - a long chat on a self-hosted endpoint is trimmed before it fills the window: the newest
#     message is always there, and so is the first request
#   - between trims the start of the prompt is the same, byte for byte
#   - context_recall finds a message that was trimmed away
#   - in trim mode, compacting writes its summary without a model call
#   - a remote endpoint set to trim keeps a 200k-window model under its context limit
#   - the default chat model is saved apart from the code one, which stays opencode's own
#   - one long request (a Code session reading a big file part by part over 24 steps) stays inside the
#     window: older steps are stubbed or left out, every tool call keeps its result, automatic
#     compaction never runs, and context_recall reads a left-out step whole by its messageID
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
endpoint() { # hosting [window] [context settings JSON]
  local w=${2:-$WINDOW} ctx=${3:-}
  [ -n "$ctx" ] || ctx='{}'
  api PUT /clank/api/endpoints "{\"endpoints\":[{\"id\":\"clank\",\"name\":\"Mock\",\"baseURL\":\"http://llm:11500/v1\",\"hosting\":\"$1\",\"context\":$ctx,\"models\":[{\"id\":\"mock-free\",\"context\":$w},{\"id\":\"mock-priced\",\"context\":$w}]}],\"defaultModel\":\"clank/mock-priced\",\"chatModel\":\"clank/mock-free\",\"smallModel\":\"clank/mock-free\"}" >/dev/null
}
new_chat() { api POST /api/session '{"location":{"directory":"/workspace/.chats"},"agent":"chat_offline","model":{"id":"mock-free","providerID":"clank"},"metadata":{"clankSurface":"chat"}}' | json '(j.data ?? j).id'; }
prompt() { api POST "/api/session/$1/prompt" "$(node -e 'console.log(JSON.stringify({text: process.argv[1]}))' "$2")" >/dev/null; }
# Waits until the server answers a chat turn again: a settings change reloads opencode's locations, and a
# turn sent while that settles can fail, which would leave two user messages side by side.
settle() {
  for _ in $(seq 1 30); do
    local s
    s=$(new_chat)
    prompt "$s" "ready?"
    for _ in $(seq 1 15); do
      f=$(api GET "/api/session/$s/message?type=assistant&limit=5&order=asc" | json '(j.data.find(m=>m.finish)||{}).finish ?? ""')
      [ "$f" = stop ] && return 0
      [ -n "$f" ] && break
      sleep 1
    done
    sleep 1
  done
  fail "the server didn't answer after the settings change"
}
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
        // The newest marker in the last user message: a trim notice before it can name earlier ones.
        last: ([...users.at(-1).matchAll(/marker-(\d+)x/g)].at(-1) ?? [])[1],
        recall: body.tools.some((t) => t.function?.name === "context_recall"),
        messages: body.messages,
      }))
    }'
}

[ -n "$LLM" ] || { echo "the test stack isn't running (dev/test-stack.sh up)"; exit 1; }

echo "1. Settings: chat and code defaults, and the policy file"
api PUT /clank/api/compaction '{"pauseAfter":100}' >/dev/null
endpoint self $WINDOW '{"mode":"trim","limit":64000,"summarizer":""}'
settle
s=$(api GET /clank/api/settings)
[ "$(echo "$s" | json 'j.chatModel')" = clank/mock-free ] && [ "$(echo "$s" | json 'j.defaultModel')" = clank/mock-priced ] && pass "chat and code defaults are saved apart" || fail "settings: $(echo "$s" | json 'JSON.stringify({d:j.defaultModel,c:j.chatModel})')"
model=$(docker exec "$SERVER" sh -c 'cat /config/opencode/opencode.json' | json 'j.model')
[ "$model" = clank/mock-priced ] && pass "opencode's own model is the code default" || fail "opencode.json model: $model"
file=$(docker exec "$SERVER" sh -c 'cat "$OPENCODE_CONTEXT_TRIM_FILE"' 2>&1)
[ "$file" = '{"local":["clank"],"pauseAfter":100,"policy":{"clank":{"mode":"trim","limit":64000}},"replay":{}}' ] && pass "the server reads the policy: $file" || fail "policy file: $file"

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

echo "5. A remote endpoint set to trim: a 200k-window model stays under a 16,000-token limit"
LIMIT=16000
endpoint remote 200000 "{\"mode\":\"trim\",\"limit\":$LIMIT}"
settle
clear_requests
sid=$(new_chat)
for i in $(seq 1 14); do prompt "$sid" "$(turn_text "$i")"; replies "$sid" "$i" || { fail "no reply to turn $i"; break; }; done
facts > /tmp/trim-limit.jsonl
node -e '
const [file, limit] = [process.argv[1], Number(process.argv[2])]
const all = require("fs").readFileSync(file, "utf8").split("\n").filter(Boolean).map(JSON.parse)
const out = (ok, msg) => console.log(`${ok ? "PASS" : "FAIL"} ${msg}`)
// The mock counts a request as its messages JSON over 4 (its prompt_tokens); 14 turns are about 32k.
const tokens = all.map((r) => Math.round(r.size / 4))
out(all.length >= 14, `${all.length} requests`)
out(Math.max(...tokens) <= limit, `every request under the limit (largest ${Math.max(...tokens)} of ${limit} tokens)`)
out(all.at(-1).trimmed && all.at(-1).original && all.at(-1).last === "14", "the last request is trimmed, keeps the first request and has the newest turn")
' /tmp/trim-limit.jsonl "$LIMIT" > /tmp/trim-limit-report.txt
while read -r line; do case $line in PASS*) pass "${line#PASS }" ;; *) fail "${line#FAIL }" ;; esac; done < /tmp/trim-limit-report.txt

endpoint self $WINDOW '{"mode":"trim","limit":64000}'
settle
echo "6. One long request: 24 steps reading a big file in a Code session"
DIR=/workspace/local/trim
docker exec "$SERVER" sh -c "mkdir -p $DIR && node -e 'for(let i=1;i<=6000;i++)console.log(\"line \"+String(i).padStart(5,\"0\")+\" of big.txt \"+\"x\".repeat(60))' > $DIR/big.txt"
code_sid=$(api POST /api/session "{\"location\":{\"directory\":\"$DIR\"},\"agent\":\"build\",\"model\":{\"id\":\"mock-free\",\"providerID\":\"clank\"}}" | json '(j.data ?? j).id')
steps=$(node -e 'for(let k=0;k<24;k++)console.log(`#tool read ${JSON.stringify({path:process.argv[1]+"/big.txt",offset:k*200+1,limit:200})}`)' "$DIR")
clear_requests
prompt "$code_sid" "Read big.txt part by part.
$steps"
# Answer any permission prompt once, until the request is done (as test-git.sh does).
n=0
for _ in $(seq 1 180); do
  for id in $(api GET "/api/session/$code_sid/permission" | json '(Array.isArray(j)?j:(j.data??[])).map(r=>r.id).join(" ")'); do
    api POST "/api/session/$code_sid/permission/$id/reply" '{"decision":"once"}' >/dev/null
  done
  n=$(api GET "/api/session/$code_sid/message?type=assistant&limit=200&order=asc" | json 'j.data.filter(m=>m.finish && m.finish!=="tool-calls").length')
  [ "${n:-0}" -ge 1 ] && break
  sleep 1
done
[ "${n:-0}" -ge 1 ] && pass "the request finished" || fail "the long request did not finish"
facts > /tmp/trim-long.jsonl
node -e '
const [file, window] = [process.argv[1], Number(process.argv[2])]
const all = require("fs").readFileSync(file, "utf8").split("\n").filter(Boolean).map(JSON.parse)
const out = (ok, msg) => console.log(`${ok ? "PASS" : "FAIL"} ${msg}`)
const calls = (r) => r.messages.flatMap((m) => (m.tool_calls ?? []).map((c) => c.id))
const results = (r) => r.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id)
out(all.length >= 25, `${all.length} requests to the model (24 tool steps and the answer)`)
const max = Math.max(...all.map((r) => r.size))
out(max < window * 3.5 * 0.9, `every request fits the window (largest ${max} of ${Math.round(window * 3.5)} bytes)`)
out(all.some((r) => r.trimmed && JSON.stringify(r.messages).includes("earlier step")), "older steps of the request are stubbed or left out, and the notice says so")
out(all.every((r) => calls(r).every((id) => results(r).includes(id)) && results(r).every((id) => calls(r).includes(id))), "every tool call has its result in every request")
out(JSON.stringify(all.at(-1).messages).includes("line 04601 of big.txt"), "the newest read is whole in the last request")
' /tmp/trim-long.jsonl "$WINDOW" > /tmp/trim-long-report.txt
while read -r line; do case $line in PASS*) pass "${line#PASS }" ;; *) fail "${line#FAIL }" ;; esac; done < /tmp/trim-long-report.txt
compactions=$(api GET "/api/session/$code_sid/message?type=compaction&limit=5" | json '(j.data ?? []).length')
[ "${compactions:-0}" = 0 ] && pass "automatic compaction never ran: trimming kept it in the window" || fail "$compactions compaction(s) ran"
first_step=$(api GET "/api/session/$code_sid/message?type=assistant&limit=200&order=asc" | json 'j.data.find(m=>m.content.some(p=>p.type==="tool"&&p.name==="read")).id')
prompt "$code_sid" "#tool context_recall {\"messageID\":\"$first_step\"}"
got=""
for _ in $(seq 1 60); do
  for id in $(api GET "/api/session/$code_sid/permission" | json '(Array.isArray(j)?j:(j.data??[])).map(r=>r.id).join(" ")'); do
    api POST "/api/session/$code_sid/permission/$id/reply" '{"decision":"once"}' >/dev/null
  done
  got=$(api GET "/api/session/$code_sid/message?type=assistant&limit=200&order=asc" | json 'JSON.stringify(j.data.flatMap(m=>m.content).filter(p=>p.type==="tool"&&p.name==="context_recall").map(p=>p.state))')
  echo "$got" | grep -q '"status":"completed"' && break
  sleep 1
done
echo "$got" | grep -q 'line 00001 of big.txt' && pass "context_recall reads the first step whole by its messageID" || fail "recall by messageID: ${got:0:300}"

echo
[ "$failures" = 0 ] && echo "all passed" || echo "$failures failed"
exit "$failures"
