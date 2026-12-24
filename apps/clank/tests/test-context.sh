#!/usr/bin/env bash
# The Context tab's numbers (patches/0021), against the running test stack and what the scripted model
# really got:
#   - full is the endpoint's own limit, not the model's window, with the mark where clank steps in
#   - in a chat that trims, only the files still in the last request count
#   - after a summary, the steps kept as they were count as files, and the summary by itself
set -u
P=caelen-clank
SERVER=${P}_server_1
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
LLM=$(docker ps -q --filter "label=com.docker.compose.project=$P" --filter "label=com.docker.compose.service=llm" | head -1)
DIR=/workspace/local/ctx
failures=0
check() { if [ "$2" = "$3" ]; then printf '  PASS  %s\n' "$1"; else printf '  FAIL  %s: got "%s", expected "%s"\n' "$1" "$2" "$3"; failures=$((failures + 1)); fi; }
api() { curl -s -X "$1" "$URL$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{let j;try{j=JSON.parse(s)}catch{j={}};console.log($1)})"; }
[ -n "$LLM" ] || { echo "the test stack isn't running (dev/test-stack.sh up)"; exit 1; }

api PUT /clank/api/endpoints '{"endpoints":[
  {"id":"clank","name":"Mock","baseURL":"http://llm:11500/v1","hosting":"remote","context":{"mode":"summarize","limit":16000},"models":[{"id":"mock-priced","context":200000}]},
  {"id":"box","name":"Box","baseURL":"http://llm:11500/v1","hosting":"self","context":{"mode":"trim","limit":24000},"models":[{"id":"mock-free","context":100000}]}],
  "defaultModel":"clank/mock-priced","chatModel":"clank/mock-priced","smallModel":"clank/mock-priced"}' >/dev/null
box=$(api GET /clank/api/settings | json 'j.endpoints[1].providerID')
docker exec "$SERVER" sh -c "rm -rf $DIR && mkdir -p $DIR && cd $DIR && git init -q . && for i in \$(seq 20); do seq 110 | sed \"s/^/small file \$i, line /\" > s\$i.js; seq 500 | sed \"s/^/big file \$i, line /\" > b\$i.txt; done && git add -A && git -c user.email=t@example.com -c user.name=t commit -qm start"

new() { api POST /api/session "{\"location\":{\"directory\":\"$DIR\"},\"agent\":\"build\",\"model\":{\"id\":\"$1\",\"providerID\":\"$2\"}}" | json '(j.data ?? j).id'; }
ask() {
  api POST "/api/session/$1/prompt" "$(node -e 'console.log(JSON.stringify({text: process.argv[1]}))' "$2")" >/dev/null
  for _ in $(seq 120); do
    [ "$(api GET "/api/session/$1/message?limit=20&order=desc" | json '(m=>m?.type==="assistant"&&!!m.finish&&m.finish!=="tool-calls")((j.data??[]).find(m=>m.type==="assistant"||m.type==="user"))')" = true ] && return
    sleep 0.5
  done
  echo "  no answer in $1"
}
reads() { for i in $(seq "$2"); do echo "#tool read {\"path\":\"$1$i.$3\"}"; done; }
usage() { api GET "/api/experimental/session/$1/context/usage?topItems=50"; }
bucket() { json "JSON.stringify(j.data.buckets.find(b=>b.id==='$1')?.$2 ?? null)"; }

echo "1. A chat that trims"
sid=$(new mock-free "$box")
for _ in $(seq 20); do [ "$(api GET "/api/model?location%5Bdirectory%5D=$DIR" | json "(j.data??[]).some(m=>m.providerID==='$box')")" = true ] && break; sleep 0.5; done
docker exec "$LLM" sh -c ': > /tmp/requests.jsonl'
ask "$sid" "Read them all.
$(reads b 14 txt)"
u=$(usage "$sid")
check "full is the endpoint's limit, not the model's 100k" "$(echo "$u" | json 'j.data.window.limit')" 24000
check "the mark is where trimming starts, before the limit" "$(echo "$u" | json 'j.data.window.compactionTrigger < 24000 && j.data.window.compactionTrigger > 12000')" true
# The files whose middle line is in the last request with tools: whole, not a stub or a cut one.
sent=$(docker exec "$LLM" cat /tmp/requests.jsonl | node -e '
  const rows = require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean).map(JSON.parse).filter((r) => r.body.tools?.length)
  const last = JSON.stringify(rows.at(-1).body.messages)
  console.log([...Array(14).keys()].map((i) => i + 1).filter((i) => last.includes(`big file ${i}, line 250`)).map((i) => `b${i}.txt`).join(" "))')
counted=$(echo "$u" | json "j.data.buckets.find(b=>b.id==='files').items.filter(i=>i.tokens>1000).map(i=>i.label.split('/').at(-1)).sort((a,b)=>a.slice(1)-b.slice(1)||parseInt(a.slice(1))-parseInt(b.slice(1))).join(' ')")
check "trimming left some of the 14 files out" "$([ "$(echo "$sent" | wc -w)" -gt 0 ] && [ "$(echo "$sent" | wc -w)" -lt 14 ] && echo yes)" yes
check "the files counted are the ones the model still has" "$counted" "$sent"

echo "2. A chat that is summarized"
sid=$(new mock-priced clank)
ask "$sid" "Read them all, one by one.
$(reads s 20 js)"
u=$(usage "$sid")
check "it was summarized" "$(echo "$u" | json 'j.data.compactionCount > 0')" true
check "the mark is the limit" "$(echo "$u" | json 'j.data.window.compactionTrigger + "/" + j.data.window.limit')" 16000/16000
check "steps kept after the summary count as files" "$(echo "$u" | json "j.data.buckets.find(b=>b.id==='files').tokens > 1500")" true
check "and not as the summary" "$(echo "$u" | json "j.data.buckets.find(b=>b.id==='compaction').tokens < 1000")" true
check "the total is the provider's own count" "$(echo "$u" | json 'j.data.window.measured')" "$(api GET "/api/session/$sid/message?limit=5&order=desc" | json '(t=>t.input+t.cache.read+t.cache.write)(j.data.find(m=>m.type==="assistant"&&m.tokens).tokens)')"

[ "$failures" = 0 ] && echo "all passed" || { echo "$failures failed"; exit 1; }
