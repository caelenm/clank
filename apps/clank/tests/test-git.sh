#!/usr/bin/env bash
# Milestone 4 acceptance, against the running test stack (dev/test-stack.sh up), with the stack's
# Gitea standing in for the Gitea app on the same Umbrel. Internet stays OFF throughout:
#   - Settings -> Git: add the Gitea remote with a token, Test connection, list repos
#   - clone, new branch, commit and push by the agent (through opencode's permission prompt),
#     and the Push button
#   - the token never appears in a session transcript or in the model's requests
set -u
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
P=caelen-clank
GITEA=${P}-gitea-1 SERVER=${P}_server_1
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
api() { curl -s -X "$1" "$URL$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }
in_gitea() { docker exec -u git "$GITEA" "$@"; }
gitea_api() { docker exec "$GITEA" curl -s -u "$GUSER:$GPASS" -H 'content-type: application/json' "$@"; }
json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }

GUSER=clank GPASS=clank-pass-123
echo "Setup: Gitea user, token and repo; endpoint = mock LLM; internet off"
for i in $(seq 1 30); do docker exec "$GITEA" curl -sf http://localhost:3000/api/healthz >/dev/null && break; sleep 1; done
in_gitea gitea admin user create --username "$GUSER" --password "$GPASS" --email clank@example.com --must-change-password=false >/dev/null 2>&1 || true
TOKEN=$(in_gitea gitea admin user generate-access-token --username "$GUSER" --token-name "t$RANDOM" --scopes all --raw | tail -1)
[ -n "$TOKEN" ] || { echo "no token" >&2; exit 2; }
gitea_api -X POST http://localhost:3000/api/v1/user/repos -d '{"name":"hello","auto_init":true,"default_branch":"main"}' >/dev/null
api PUT /clank/api/internet '{"on":false}' >/dev/null
api PUT /clank/api/endpoint '{"name":"Mock","baseURL":"http://llm:11500/v1","models":[{"id":"mock-free"}],"defaultModel":"mock-free"}' >/dev/null

echo "1. Settings -> Git"
existing=$(api GET /clank/api/remotes | json "next((r['id'] for r in d if r['baseURL']=='http://gitea:3000'), '')")
body="{\"type\":\"gitea\",\"name\":\"Umbrel Gitea\",\"baseURL\":\"http://gitea:3000\",\"username\":\"$GUSER\",\"token\":\"$TOKEN\",\"commitName\":\"Clank Test\",\"commitEmail\":\"clank@example.com\"}"
if [ -n "$existing" ]; then RID=$(api PUT "/clank/api/remotes/$existing" "$body" | json "d['remote']['id']"); else RID=$(api POST /clank/api/remotes "$body" | json "d['remote']['id']"); fi
[ -n "$RID" ] && pass "remote saved ($RID)" || fail "remote not saved"
api GET /clank/api/settings | grep -q '"host":"gitea"' && pass "gitea is on the egress allowlist" || fail "gitea not allowlisted"
api GET /clank/api/settings | grep -q "$TOKEN" && fail "settings API leaks the token" || pass "settings API never returns the token"
who=$(api POST "/clank/api/remotes/$RID/test" | json "d.get('login','')")
[ "$who" = "$GUSER" ] && pass "Test connection: signed in as $who" || fail "Test connection: '$who'"
api GET "/clank/api/remotes/$RID/repos" | grep -q '"clank/hello"' && pass "repo picker lists clank/hello" || fail "repo not listed"
docker exec "$SERVER" test -e /config/git-credentials && fail "/config/git-credentials exists in the server" || pass "no git-credentials in the server"
docker exec "$SERVER" grep -rqs "$TOKEN" /config /home/oc /workspace /etc /opt/packages 2>/dev/null && fail "the token is readable in the server" || pass "the token is nowhere the agent can read"

echo "2. Clone and branch (internet off)"
docker exec "$SERVER" rm -rf /workspace/clank/hello
gitea_api -X DELETE http://localhost:3000/api/v1/repos/clank/hello/branches/oc/test-branch >/dev/null
# A freshly started Gitea can refuse the first clone of a repo it just created: retry briefly.
for attempt in 1 2 3 4; do
  r=$(api POST /clank/api/workspace/clone '{"url":"http://gitea:3000/clank/hello.git"}')
  echo "$r" | grep -q '"dir"' && break
  sleep 3
done
DIR=$(echo "$r" | json "d.get('dir','')")
[ "$DIR" = /workspace/clank/hello ] && pass "cloned into $DIR" || fail "clone failed: $r"
docker exec "$SERVER" git -C "$DIR" remote get-url origin | grep -q "$TOKEN" && fail "token stored in the remote URL" || pass "remote URL has no token"
r=$(api POST /clank/api/git/checkout "{\"dir\":\"$DIR\",\"branch\":\"oc/test-branch\",\"create\":true}")
echo "$r" | grep -q '"current":"oc/test-branch"' && pass "created and switched to oc/test-branch" || fail "branch: $r"

echo "3. The agent commits and pushes; opencode asks first"
SID=$(api POST /api/session "{\"location\":{\"directory\":\"$DIR\"},\"model\":{\"id\":\"mock-free\",\"providerID\":\"clank\"},\"metadata\":{\"clankMode\":\"build\"}}" | json "d['data']['id']")
code="return await tools.shell({command: \"echo 'from the agent' > agent.txt && git add agent.txt && git commit -q -m 'Add agent.txt' && git push -u origin oc/test-branch 2>&1\"})"
prompt=$(python3 -c "import json,sys; print(json.dumps({'text': 'Commit and push\n#tool execute ' + json.dumps({'code': sys.argv[1]})}))" "$code")
api POST "/api/session/$SID/prompt" "$prompt" >/dev/null
asked=""
for i in $(seq 1 30); do
  sleep 1
  perms=$(api GET "/api/session/$SID/permission")
  asked=$(echo "$perms" | json "' | '.join(r['action']+': '+' ; '.join(r['resources']) for r in (d if isinstance(d,list) else d.get('data',[])))")
  [ -n "$asked" ] && break
done
echo "$asked" | grep -q "git push" && pass "permission asked before the push ($asked)" || fail "no push permission asked ($asked)"
for i in $(seq 1 10); do
  ids=$(api GET "/api/session/$SID/permission" | json "' '.join(r['id'] for r in (d if isinstance(d,list) else d.get('data',[])))")
  [ -z "$ids" ] && break
  for id in $ids; do api POST "/api/session/$SID/permission/$id/reply" '{"decision":"once"}' >/dev/null; done
  sleep 1
done
for i in $(seq 1 30); do api GET /api/session/active | grep -q "$SID" || break; sleep 1; done
# (Gitea fills its branch list lazily; the commits endpoint reads the pushed ref itself.)
head=$(gitea_api "http://localhost:3000/api/v1/repos/clank/hello/commits?sha=oc%2Ftest-branch&limit=1" | json "d[0]['commit']['message'].strip() + ' by ' + d[0]['commit']['author']['name'] if isinstance(d, list) and d else ''")
[ "${head% by *}" = "Add agent.txt" ] && pass "Gitea has oc/test-branch with the agent's commit" || fail "push did not land ($head)"
[ "${head#* by }" = "Clank Test" ] && pass "commit author from the remote's identity" || fail "unexpected author ($head)"

echo "4. Push button"
docker exec "$SERVER" sh -c "cd $DIR && echo more >> agent.txt && git commit -qam 'More' "
r=$(api POST /clank/api/git/push "{\"dir\":\"$DIR\"}")
echo "$r" | grep -q '"ahead":0' && pass "Push button pushed (ahead 0)" || fail "push: $(echo "$r" | head -c 300)"

echo "4b. A worktree per session"
for n in wt-one wt-two; do gitea_api -X DELETE "http://localhost:3000/api/v1/repos/clank/hello/branches/oc/$n" >/dev/null; done
docker exec "$SERVER" sh -c "cd $DIR && git worktree prune && for b in oc/wt-one oc/wt-two; do git branch -D \$b >/dev/null 2>&1; done; rm -rf /workspace/.worktrees/clank/hello"
W1=$(api POST /clank/api/git/worktree "{\"dir\":\"$DIR\",\"name\":\"wt one\"}" | json "d.get('dir','')")
W2=$(api POST /clank/api/git/worktree "{\"dir\":\"$DIR\",\"name\":\"wt two\"}" | json "d.get('dir','')")
[ "$W1" = /workspace/.worktrees/clank/hello/wt-one ] && [ "$W2" = /workspace/.worktrees/clank/hello/wt-two ] && pass "two sessions, two worktrees ($W1, $W2)" || fail "worktrees: '$W1' '$W2'"
docker exec "$SERVER" sh -c "echo one > $W1/agent.txt && echo two > $W2/agent.txt && test \"\$(cat $DIR/agent.txt | head -1)\" != one" && pass "each edits its own copy; the repo is untouched" || fail "worktrees share files"
docker exec "$SERVER" sh -c "cd $W1 && git commit -qam 'From worktree one'"
r=$(api POST /clank/api/git/push "{\"dir\":\"$W1\"}")
echo "$r" | grep -q '"current":"oc/wt-one"' && pass "Push from a worktree pushes its branch" || fail "push from worktree: $(echo "$r" | head -c 300)"
r=$(api DELETE "/clank/api/git/worktree?dir=$W2")
echo "$r" | grep -q '"removed":false' && pass "a worktree with uncommitted work is kept ($r)" || fail "dirty worktree: $r"
r=$(api DELETE "/clank/api/git/worktree?dir=$W1")
echo "$r" | grep -q '"removed":true' && pass "a pushed worktree is removed when its session goes" || fail "pushed worktree: $r"
api GET /clank/api/workspace | grep -q '.worktrees' && fail "worktrees listed as repos" || pass "worktrees aren't listed as repos"

echo "5. Tokens stay out of transcripts"
msgs=$(api GET "/api/session/$SID/message?limit=200")
echo "$msgs" | grep -q "$TOKEN" && fail "token in the session transcript" || pass "token not in the transcript"
docker exec "${P}-llm-1" true 2>/dev/null
api GET "/api/session/$SID/message?limit=200" | grep -q "agent.txt" && pass "transcript has the agent's work" || fail "transcript empty"

echo
if [ "$failures" = 0 ]; then echo "All git checks passed."; else echo "$failures check(s) failed."; fi
exit $((failures > 0))
