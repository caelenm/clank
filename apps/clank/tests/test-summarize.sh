#!/usr/bin/env bash
# Summaries at the context limit and the pause after many steps (patches/0008, gateway/context.mjs),
# against the running test stack. The mock's summaries carry a count of the steps done, as a real
# one carries the state of the work, so a task that loses its place repeats a step and fails here.
#   - a remote Code task of 24 reads, several times longer than its limit, is summarized on the way and
#     finishes: every read once, in order, every request near the limit, your message word for word and the
#     last steps after the summary as the tool calls and results they were
#   - by the chat's own model unless another is picked; a picked one that fails gives way to the
#     chat's own, and the checkpoint says so; the calls show in Usage under the model that made them
#   - a summarizer on someone else's service gets nothing until its address is approved
#   - what goes to someone else's service has its secrets masked and carries no system prompt, and a chat
#     with replies from another endpoint doesn't go there at all
#   - /compact does it on request
#   - the agent stops after the number of steps you set, with tools off, and goes on when told to
#   - a DeepSeek-style thinking model, which refuses a step sent back without its reasoning, gets one
#     line for earlier steps and the newest whole
set -u
P=caelen-clank
SERVER=${P}_server_1
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
LLM=$(docker ps -q --filter "label=com.docker.compose.project=$P" --filter "label=com.docker.compose.service=llm" | head -1)
DIR=/workspace/local/sum
LIMIT=16000
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
api() { curl -s -X "$1" "$URL$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log($1)})"; }
report() { while read -r line; do case $line in PASS*) pass "${line#PASS }" ;; *) fail "${line#FAIL }" ;; esac; done; }
requests() { docker exec "$LLM" cat /tmp/requests.jsonl 2>/dev/null; }
clear_requests() { docker exec "$LLM" sh -c ': > /tmp/requests.jsonl'; }
policy() { docker exec "$SERVER" sh -c 'cat "$OPENCODE_CONTEXT_TRIM_FILE"'; }
# The paid endpoint with these context settings, a box of the user's own, and someone else's service.
endpoints() {
  api PUT /clank/api/endpoints "{\"endpoints\":[
    {\"id\":\"clank\",\"name\":\"Mock\",\"baseURL\":\"http://llm:11500/v1\",\"hosting\":\"remote\",\"context\":$1,\"models\":[{\"id\":\"mock-priced\",\"context\":200000},{\"id\":\"mock-deepseek-priced\",\"context\":200000}]},
    {\"id\":\"box\",\"name\":\"Box\",\"baseURL\":\"http://llm:11500/v1\",\"hosting\":\"self\",\"models\":[{\"id\":\"mock-free\",\"context\":100000},{\"id\":\"mock-broken\",\"context\":100000}]},
    {\"id\":\"other\",\"name\":\"Other\",\"baseURL\":\"http://llm:11500/v1\",\"hosting\":\"remote\",\"models\":[{\"id\":\"mock-free\",\"context\":100000}]}],
    \"defaultModel\":\"clank/mock-priced\",\"chatModel\":\"clank/mock-priced\",\"smallModel\":\"clank/mock-priced\"}"
}
new_session() { api POST /api/session "{\"location\":{\"directory\":\"$DIR\"},\"agent\":\"build\",\"model\":{\"id\":\"$1\",\"providerID\":\"clank\"}}" | json '(j.data ?? j).id'; }
prompt() { api POST "/api/session/$1/prompt" "$(node -e 'console.log(JSON.stringify({text: process.argv[1]}))' "$2")" >/dev/null; }
# Answers permission prompts until the session has $2 finished replies; prints the last one.
answer() {
  for _ in $(seq 1 180); do
    for id in $(api GET "/api/session/$1/permission" | json '(Array.isArray(j)?j:(j.data??[])).map(r=>r.id).join(" ")'); do
      api POST "/api/session/$1/permission/$id/reply" '{"decision":"once"}' >/dev/null
    done
    out=$(api GET "/api/session/$1/message?type=assistant&limit=200&order=asc" | json "(d=>d.length>=$2?d.at(-1):'')(j.data.filter(m=>m.finish&&m.finish!=='tool-calls').map(m=>m.finish+':'+m.content.filter(p=>p.type==='text').map(p=>p.text).join('')))")
    [ -n "$out" ] && { echo "$out"; return 0; }
    sleep 1
  done
  return 1
}
# Waits until a session answers: a settings change reloads opencode's locations.
settle() {
  for _ in $(seq 1 20); do
    s=$(new_session mock-priced)
    prompt "$s" "ready?"
    answer "$s" 1 | grep -q '^stop:' && return 0
    sleep 1
  done
  fail "the server didn't answer after the settings change"
}
reads() { api GET "/api/session/$1/message?type=assistant&limit=200&order=asc" | json 'j.data.flatMap(m=>m.content).filter(p=>p.type==="tool"&&p.name==="read").map(p=>(p.state.input.offset-1)/40).join(" ")'; }
summaries() { api GET "/api/session/$1/message?type=compaction&limit=50&order=asc"; }
task="Read big.txt part by part. The word for word test: keep the 7px margin.
$(node -e 'for(let k=0;k<24;k++)console.log(`#tool read ${JSON.stringify({path:"big.txt",offset:k*40+1,limit:40})}`)')"
ALL=$(seq -s ' ' 0 23 | sed 's/ $//')

[ -n "$LLM" ] || { echo "the test stack isn't running (dev/test-stack.sh up)"; exit 1; }
docker exec "$SERVER" sh -c "mkdir -p $DIR && node -e 'for(let i=1;i<=2000;i++)console.log(\"line \"+String(i).padStart(5,\"0\")+\" of big.txt \"+\"x\".repeat(60))' > $DIR/big.txt"

echo "1. The defaults, and a summarizer that needs a yes"
api PUT /clank/api/compaction '{"pauseAfter":100}' >/dev/null
endpoints '{"mode":"summarize","limit":64000,"summarizer":""}' >/dev/null
[ "$(policy | json 'JSON.stringify(j.policy)')" = '{"clank":{"mode":"summarize","limit":64000},"clank-box":{"mode":"trim","limit":64000},"clank-other":{"mode":"summarize","limit":64000}}' ] && pass "remote endpoints summarize, self-hosted ones trim" || fail "policy: $(policy)"
problem=$(endpoints '{"summarizer":"clank-other/mock-free"}' | json 'j.endpoints[0].context.problem')
[ "$problem" = approval ] && ! policy | grep -q '"model"' && pass "someone else's service isn't used until its address is approved" || fail "problem: $problem, policy: $(policy)"
endpoints '{"summarizer":"clank-other/mock-free","summarizerURL":"http://llm:11500/v1"}' >/dev/null
policy | grep -q '"model":"clank-other/mock-free"' && pass "and is after" || fail "policy: $(policy)"

echo "2. A task several times longer than its limit, summarized by the chat's own model"
endpoints "{\"limit\":$LIMIT,\"summarizer\":\"\"}" >/dev/null
settle
clear_requests
sid=$(new_session mock-priced)
prompt "$sid" "$task"
out=$(answer "$sid" 1)
echo "$out" | grep -q '^stop:done: ' && pass "it finished: ${out:0:80}" || fail "answer: ${out:0:300}"
[ "$(reads "$sid")" = "$ALL" ] && pass "every part read once, in order" || fail "reads: $(reads "$sid")"
summaries "$sid" > /tmp/sum-messages.json
requests > /tmp/sum-requests.jsonl
node -e '
const [messages, log, limit] = [process.argv[1], process.argv[2], Number(process.argv[3])]
const read = (f) => require("fs").readFileSync(f, "utf8")
const out = (ok, msg) => console.log(`${ok ? "PASS" : "FAIL"} ${msg}`)
const text = (c) => typeof c === "string" ? c : (c ?? []).map((p) => p.text ?? "").join("")
const done = JSON.parse(read(messages)).data
out(done.length >= 2 && done.every((c) => c.status === "completed"), `${done.length} summaries, all completed`)
out(done.every((c) => c.model?.id === "mock-priced" && !c.metadata?.clankNote), "by the chat model, with nothing to explain")
out(done.every((c) => c.summary.split("keep the 7px margin").length === 2), "each has the user message word for word, once")
const all = read(log).split("\n").filter(Boolean).map((l) => JSON.parse(l).body).filter((b) => (b.tools ?? []).length)
const asks = (b) => /structured summary|Update the existing checkpoint/.test(text(b.messages.at(-1).content))
const steps = all.filter((b) => !asks(b)), sums = all.filter(asks)
out(sums.length === done.length, `one model call for each (${sums.length})`)
const size = (b) => Math.round(JSON.stringify(b.messages).length / 4)
const largest = Math.max(...steps.map(size))
out(largest < limit * 1.15, `every step near the limit or under it (largest ${largest} of ${limit} tokens)`)
const at = all.indexOf(sums[0])
out(JSON.stringify(sums[0].messages.slice(0, -1)).startsWith(JSON.stringify(all[at - 1].messages).slice(0, -1)) && JSON.stringify(sums[0].tools) === JSON.stringify(all[at - 1].tools), "the summarizer gets the last request whole and unchanged, so its cached start is reused")
const next = all[at + 1].messages
const from = next.findIndex((m) => text(m.content).includes("<conversation-checkpoint>"))
const kept = next.slice(from + 1)
out(from >= 0 && kept.length >= 2 && kept[0].role === "assistant" && !text(next[from].content).includes("<recent-context>"), `the next step starts from the summary and the last ${kept.filter((m) => m.role === "tool").length} steps, as real steps`)
out(kept.some((m) => m.role === "tool" && m.tool_call_id === sums[0].messages.at(-2).tool_call_id && text(m.content) === text(sums[0].messages.at(-2).content)), "the newest of them whole")
out(size(all[at + 1]) < limit * 0.75, `with room to go on (${size(all[at + 1])} tokens)`)
const ids = (b, f) => b.messages.flatMap(f).sort().join()
out(steps.every((b) => ids(b, (m) => (m.tool_calls ?? []).map((c) => c.id)) === ids(b, (m) => m.role === "tool" ? [m.tool_call_id] : [])), "every tool call has its result in every request")
' /tmp/sum-messages.json /tmp/sum-requests.jsonl "$LIMIT" > /tmp/sum-report.txt
report < /tmp/sum-report.txt

echo "3. Another model writes the summaries, and one that fails gives way"
endpoints "{\"limit\":$LIMIT,\"summarizer\":\"clank-box/mock-free\"}" >/dev/null
settle
sid=$(new_session mock-priced)
prompt "$sid" "$task"
out=$(answer "$sid" 1)
who=$(summaries "$sid" | json '[...new Set(j.data.map(c=>c.model?.providerID+"/"+c.model?.id))].join()')
[ "$who" = clank-box/mock-free ] && [ "$(reads "$sid")" = "$ALL" ] && pass "the box summarized, and the task finished" || fail "by $who; reads: $(reads "$sid"); ${out:0:200}"
sleep 3
api GET /clank/api/tokens | json 'j.calls.some(c=>c.providerID==="clank-box"&&c.model==="mock-free")' | grep -q true && pass "its calls show in Usage" || fail "no calls of the box in Usage"
endpoints "{\"limit\":$LIMIT,\"summarizer\":\"clank-box/mock-broken\"}" >/dev/null
settle
sid=$(new_session mock-priced)
prompt "$sid" "$task"
out=$(answer "$sid" 1)
notes=$(summaries "$sid" | json 'j.data.length>0 && j.data.every(c=>c.status==="completed"&&c.model?.id==="mock-priced"&&/summarizer failed.*broken.*own model/.test(c.metadata?.clankNote??""))')
[ "$notes" = true ] && [ "$(reads "$sid")" = "$ALL" ] && pass "a broken summarizer: the chat's own model did it, said so, and the task finished" || fail "notes: $(summaries "$sid" | head -c 600); reads: $(reads "$sid")"

echo "3b. Someone else's service"
endpoints "{\"limit\":$LIMIT,\"summarizer\":\"clank-other/mock-free\",\"summarizerURL\":\"http://llm:11500/v1\"}" >/dev/null
settle
clear_requests
outside=$(new_session mock-priced)
prompt "$outside" "Log in with mysql --password=hunter2secret first. $task"
answer "$outside" 1 >/dev/null
requests | node -e '
const lines = require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean).map(JSON.parse)
const out = (ok, msg) => console.log(`${ok ? "PASS" : "FAIL"} ${msg}`)
const sent = lines.filter((l) => l.body.model === "mock-free"), own = lines.filter((l) => l.body.model === "mock-priced" && (l.body.tools ?? []).length)
out(sent.length > 0, `it summarized (${sent.length} calls)`)
out(sent.every((l) => !JSON.stringify(l.body).includes("hunter2secret") && JSON.stringify(l.body).includes("--password=[redacted]")), "it never saw the password")
out(own.every((l) => JSON.stringify(l.body).includes("hunter2secret")), "the chat model, which has to use it, still does")
const system = (l) => l.body.messages.filter((m) => m.role === "system").map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n")
// opencode adds a line or two of its own (the model it runs on); clank.md, skills and instruction files must not be there.
const setup = /<available_skills>|# Clank|# Working in fewer steps|Instructions from:/i
out(own.some((l) => setup.test(system(l))) && sent.every((l) => system(l).length < 800 && !setup.test(system(l))), `nor the system prompt, where your memories and instructions are (${Math.max(...sent.map((l) => system(l).length))} characters of ${Math.max(...own.map((l) => system(l).length))})`)
out(sent.every((l) => l.headers["x-clank-outside-summary"] === undefined), "the mark for the gateway stays in clank")
' > /tmp/sum-outside.txt
report < /tmp/sum-outside.txt
clear_requests
sid=$(api POST /api/session "{\"location\":{\"directory\":\"$DIR\"},\"agent\":\"build\",\"model\":{\"id\":\"mock-free\",\"providerID\":\"clank-box\"}}" | json '(j.data ?? j).id')
prompt "$sid" "Something private."
answer "$sid" 1 >/dev/null
api POST "/api/session/$sid/model" '{"model":{"id":"mock-priced","providerID":"clank"}}' >/dev/null
prompt "$sid" "$task"
answer "$sid" 2 >/dev/null
who=$(summaries "$sid" | json 'j.data.length>1 && j.data.every(c=>c.model?.id==="mock-priced"&&/replies from another endpoint/.test(c.metadata?.clankNote??""))')
[ "$who" = true ] && pass "a chat that began on your own box is summarized by its own model, every time, and says so" || fail "mixed chat: $(summaries "$sid" | json 'JSON.stringify(j.data.map(c=>[c.model,c.metadata?.clankNote]))')"

echo "4. /compact"
sid=$outside
before=$(summaries "$sid" | json 'j.data.length')
prompt "$sid" "One more thing."
answer "$sid" 2 >/dev/null
api POST "/api/session/$sid/compact" '{}' >/dev/null
for _ in $(seq 1 30); do
  last=$(summaries "$sid" | json 'j.data.length+" "+j.data.at(-1).status+" "+j.data.at(-1).reason')
  [ "$last" = "$((before + 1)) completed manual" ] && break
  sleep 1
done
[ "$last" = "$((before + 1)) completed manual" ] && pass "summarizes on request" || fail "after /compact: $last (before: $before)"

echo "5. The pause"
api PUT /clank/api/compaction '{"pauseAfter":10}' >/dev/null
endpoints '{"limit":64000,"summarizer":""}' >/dev/null
settle
clear_requests
sid=$(new_session mock-priced)
prompt "$sid" "$task"
out=$(answer "$sid" 1)
echo "$out" | grep -q '^stop:Paused after 10 steps\.' && [ "$(reads "$sid" | wc -w)" = 9 ] && pass "stopped at step 10 after 9 reads: ${out:0:80}" || fail "answer: ${out:0:300}; reads: $(reads "$sid")"
[ "$(requests | tail -1 | json 'j.body.tool_choice')" = none ] && pass "with tools off for that step" || fail "tool_choice: $(requests | tail -1 | json 'j.body.tool_choice')"
prompt "$sid" "continue
#tool read {\"path\":\"big.txt\",\"offset\":361,\"limit\":40}"
out=$(answer "$sid" 2)
echo "$out" | grep -q '^stop:done: ' && [ "$(reads "$sid" | wc -w)" = 10 ] && pass "continue starts a new count" || fail "after continue: ${out:0:200}"
api PUT /clank/api/compaction '{"pauseAfter":100}' >/dev/null

echo "6. A DeepSeek-style thinking model"
# The mock refuses a request whose earlier tool-call steps lack non-empty reasoning_content, as DeepSeek does.
endpoints "{\"limit\":$LIMIT,\"summarizer\":\"\"}" >/dev/null
api POST /clank/api/endpoint/replay '{"endpointId":"clank"}' >/dev/null
settle
[ "$(policy | json 'j.replay["clank/mock-deepseek-priced"]')" = placeholder ] && pass "it takes one line in place of earlier reasoning" || fail "replay: $(policy)"
clear_requests
sid=$(new_session mock-deepseek-priced)
prompt "$sid" "$task"
out=$(answer "$sid" 1)
echo "$out" | grep -q '^stop:done: ' && [ "$(reads "$sid")" = "$ALL" ] && pass "the task ran through, summaries included ($(summaries "$sid" | json 'j.data.length'))" || fail "answer: ${out:0:300}; reads: $(reads "$sid")"
requests | node -e '
const lines = require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean).map(JSON.parse)
const out = (ok, msg) => console.log(`${ok ? "PASS" : "FAIL"} ${msg}`)
const agent = lines.map((l) => l.body).filter((b) => b.model === "mock-deepseek-priced" && (b.tools ?? []).length)
const steps = (b) => b.messages.filter((m) => m.role === "assistant" && (m.tool_calls ?? []).length)
const long = agent.toSorted((a, b) => steps(b).length - steps(a).length)[0]
const earlier = steps(long).slice(0, -1).map((m) => m.reasoning_content)
out(earlier.length >= 4 && earlier.every((r) => r === "[earlier reasoning omitted]"), `earlier steps reasoning sent back as one line (${earlier.length} steps)`)
out(/^Thinking about step/.test(steps(long).at(-1)?.reasoning_content ?? ""), "the newest step keeps its own reasoning whole")
const system = long.messages.filter((m) => m.role === "system").map((m) => typeof m.content === "string" ? m.content : "").join("\n")
out(system.includes("# Working in fewer steps"), "the step-saving instructions are in the system prompt")
' > /tmp/sum-think.txt
report < /tmp/sum-think.txt
sleep 3
split=$(api GET /clank/api/tokens | json '(l=>l?.breakdown?(l.breakdown.fixed+l.breakdown.conversation+l.breakdown.reasoning+l.breakdown.toolResults)+" "+l.input:"none")(j.lastRemote)')
[ "${split% *}" = "${split#* }" ] && [ "$split" != none ] && pass "Usage splits the last call's input, and the parts add up (${split% *})" || fail "split: $split"

echo
[ "$failures" = 0 ] && echo "all passed" || echo "$failures failed"
exit "$failures"
