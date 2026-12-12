#!/usr/bin/env bash
# What a Code request costs before any conversation, against the running test stack: the system prompt
# (opencode's, clank.md, skills list, MCP notes) and every tool schema ride along in every step of an
# agent loop, so on an API billed per input token they are paid again on each tool call.
#   - prints the fixed part of the first request of a Code session, in tokens (bytes / 3.5), by part
#   - fails if it's over FIXED_BUDGET in input token efficiency mode: 8,500 tokens by default, about 10% over what
#     0.4.31 sent (7,752: opencode's Code Mode section, which documents the built-in tools behind `execute`, is
#     3,708 of it; clank.md 689; the 12 direct tool schemas 2,835), so anything that grows it shows up here
#   - in the mode, the clank tools a coding turn rarely needs (gateway/features.mjs CODE_DROPPED) aren't sent and
#     the step-saving instructions are; out of it, both are as before 0.4.31
set -u
P=caelen-clank
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
LLM=$(docker ps -q --filter "label=com.docker.compose.project=$P" --filter "label=com.docker.compose.service=llm" | head -1)
FIXED_BUDGET=${FIXED_BUDGET:-8500}
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
api() { curl -s -X "$1" "$URL$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log($1)})"; }

# The first request of a new Code session, with the endpoint in efficiency mode or not ($1: true|false).
first_request() {
  api PUT /clank/api/endpoints "{\"endpoints\":[{\"id\":\"clank\",\"name\":\"Mock\",\"baseURL\":\"http://llm:11500/v1\",\"hosting\":\"remote\",\"efficiency\":$1,\"models\":[{\"id\":\"mock-free\",\"context\":200000},{\"id\":\"mock-priced\",\"context\":200000}]}],\"defaultModel\":\"clank/mock-priced\",\"chatModel\":\"clank/mock-free\",\"smallModel\":\"clank/mock-free\"}" >/dev/null
  [ "$1" = true ] && api POST /clank/api/endpoint/replay '{"endpointId":"clank"}' >/dev/null
  sleep 2
  docker exec "$LLM" sh -c ': > /tmp/requests.jsonl'
  local sid n
  sid=$(api POST /api/session '{"location":{"directory":"/workspace"},"agent":"build","model":{"id":"mock-priced","providerID":"clank"}}' | json '(j.data ?? j).id')
  api POST "/api/session/$sid/prompt" '{"text":"hello"}' >/dev/null
  for _ in $(seq 1 60); do
    n=$(api GET "/api/session/$sid/message?type=assistant&limit=20&order=asc" | json 'j.data.filter(m=>m.finish).length')
    [ "${n:-0}" -ge 1 ] && break
    sleep 1
  done
  docker exec "$LLM" cat /tmp/requests.jsonl
}
report() {
  while read -r line; do
    case $line in
      PASS*) pass "${line#PASS }" ;;
      INFO*) printf '        %s\n' "${line#INFO }" ;;
      *) fail "${line#FAIL }" ;;
    esac
  done
}

echo "Fixed text of a Code request in input token efficiency mode (tokens, at 3.5 bytes each)"
first_request true | node -e '
const budget = Number(process.argv[1])
const lines = require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean).map(JSON.parse)
const req = lines.map((l) => l.body).find((b) => (b.tools ?? []).length && b.model === "mock-priced" && !JSON.stringify(b.tools).includes("\"ping\""))
if (!req) { console.log("FAIL no Code request reached the model"); process.exit() }
const t = (s) => Math.round((typeof s === "string" ? s : JSON.stringify(s)).length / 3.5)
const text = (c) => typeof c === "string" ? c : (c ?? []).map((p) => p.text ?? "").join("")
const system = req.messages.filter((m) => m.role === "system").map((m) => text(m.content)).join("\n")
const tools = req.tools.map((x) => ({ name: x.function?.name, tokens: t(x) })).sort((a, b) => b.tokens - a.tokens)
const toolTotal = tools.reduce((a, x) => a + x.tokens, 0)
const row = (name, n) => console.log(`INFO ${String(n).padStart(7)}  ${name}`)
row("system prompt", t(system))
// Its parts, by the headings clank.md and opencode put in it.
for (const part of system.split(/\n(?=# )/)) row(`  ${part.split("\n")[0].slice(0, 60)}`, t(part))
row(`tool schemas (${tools.length})`, toolTotal)
for (const x of tools) row(`  ${x.name}`, x.tokens)
const total = t(system) + toolTotal
row("total", total)
console.log(`${total <= budget ? "PASS" : "FAIL"} fixed text ${total} of ${budget} tokens`)
const names = tools.map((x) => x.name)
const dropped = ["kiwix_search", "kiwix_list", "render_preview", "pack_list", "doctor"].filter((n) => names.some((x) => x.endsWith(n)))
console.log(`${dropped.length ? "FAIL" : "PASS"} rarely needed clank tools left out of Code${dropped.length ? ": " + dropped.join(", ") : ""}`)
console.log(`${names.some((x) => x.endsWith("share_file")) ? "PASS" : "FAIL"} share_file is still offered`)
console.log(`${system.includes("# Input token efficiency") ? "PASS" : "FAIL"} the step-saving instructions are sent`)
' "$FIXED_BUDGET" > /tmp/budget-report.txt
report < /tmp/budget-report.txt

echo "Out of the mode: as before"
first_request false | node -e '
const lines = require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean).map(JSON.parse)
const req = lines.map((l) => l.body).find((b) => (b.tools ?? []).length && b.model === "mock-priced")
if (!req) { console.log("FAIL no Code request reached the model"); process.exit() }
const names = req.tools.map((x) => x.function?.name ?? "")
const system = req.messages.filter((m) => m.role === "system").map((m) => typeof m.content === "string" ? m.content : "").join("\n")
console.log(`${names.some((x) => x.endsWith("kiwix_search")) ? "PASS" : "FAIL"} the clank tools are all offered (${names.length} tools)`)
console.log(`${system.includes("# Input token efficiency") ? "FAIL" : "PASS"} no step-saving instructions`)
' > /tmp/budget-off.txt
report < /tmp/budget-off.txt

echo
[ "$failures" = 0 ] && echo "all passed" || echo "$failures failed"
exit "$failures"
