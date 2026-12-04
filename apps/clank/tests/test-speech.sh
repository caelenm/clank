#!/usr/bin/env bash
# Local speech, against the running test stack (dev/test-stack.sh up):
#   - the speech container runs as uid 1000, read-only, with no capabilities and no route out
#   - the agent's container can't resolve or reach it; it can't reach the agent's either
#   - the models arrive through the gateway (or from SPEECH_MODELS_SRC, a folder that already
#     holds them, to save the 840 MB download) and are read-only in the speech container
#   - built-in speech-to-text transcribes tests/fixtures/hello.wav through the gateway, with every
#     downloaded model (not only the one this hardware prefers: whisper on a GPU is what broke
#     last time), and each model proves itself on one fixed clip before it answers anything
#   - text-to-speech returns a valid WAV longer than a second, and it round-trips through STT
set -u
P=caelen-clank
SERVER=${P}_server_1 GATEWAY=${P}_gateway_1 SPEECH=${P}_speech_1
URL=${URL:-http://127.0.0.1:${TEST_PORT:-8517}}
HERE="$(cd "$(dirname "$0")" && pwd)"
DATA="${APP_DATA_DIR:-$HERE/.appdata}/data/speech"
failures=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
api() { curl -s -X "$1" "$URL/clank/api/$2" -H 'x-clank: 1' -H 'content-type: application/json' ${3:+-d "$3"}; }

for c in "$SERVER" "$GATEWAY" "$SPEECH"; do
  [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" = true ] || { echo "$c is not running" >&2; exit 2; }
done

echo "1. The speech container"
uid=$(docker exec "$SPEECH" sh -c 'awk "/^Uid:/ {print \$2}" /proc/1/status')
[ "$uid" = 1000 ] && pass "runs as uid 1000" || fail "uid is '$uid'"
caps=$(docker exec "$SPEECH" sh -c 'awk "/^CapEff/ {print \$2}" /proc/self/status')
[ "$caps" = 0000000000000000 ] && pass "no capabilities" || fail "capabilities $caps"
[ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$SPEECH")" = true ] && pass "read-only root" || fail "writable root"
nets=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$SPEECH")
[ "$nets" = "${P}_voice " ] && pass "on the voice network only" || fail "networks: $nets"
out=$(docker exec "$SPEECH" /opt/speech/venv/bin/python -c "
import socket
for host, port in [('1.1.1.1', 443), ('$SERVER', 4096), ('llm', 11500)]:
    try:
        socket.create_connection((host, port), timeout=3); print('reached', host)
    except OSError:
        pass
" 2>&1)
[ -z "$out" ] && pass "reaches nothing: not the internet, the agent's container or Umbrel's network" || fail "$out"
docker exec "$SERVER" getent hosts "$SPEECH" >/dev/null 2>&1 && fail "the agent's container resolves $SPEECH" || pass "the agent's container can't resolve the speech container"
code=$(docker exec "$SERVER" curl -s --noproxy '*' -o /dev/null -w '%{http_code}' --max-time 5 "http://$SPEECH:8000/health" 2>/dev/null)
[ "$code" = 000 ] && pass "and can't reach it directly" || fail "the agent's container reached speech ($code)"
code=$(docker exec "$SERVER" curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://$SPEECH:8000/health" 2>/dev/null)
[ "$code" = 403 ] || [ "$code" = 000 ] && pass "or through the egress proxy ($code)" || fail "the proxy took the agent to speech ($code)"
code=$(docker exec "$SERVER" curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$URL/clank/api/speech/models" 2>/dev/null)
[ "$code" != 200 ] && pass "nor the gateway's speech routes ($code)" || fail "the agent's container used the gateway's speech routes"

echo "2. Models"
if [ -n "${SPEECH_MODELS_SRC:-}" ]; then
  for id in parakeet-tdt-0.6b-v3 kokoro-82m-v1.0; do
    if [ ! -f "$DATA/$id/.complete" ]; then
      rm -rf "$DATA/$id" && cp -a "$SPEECH_MODELS_SRC/$id" "$DATA/$id"
      rev=$(node -e "console.log(require('$HERE/../gateway/speech-models.json')['$id'].revision)")
      echo "{\"revision\":\"$rev\"}" > "$DATA/$id/.complete"
      chown -R 1000:1000 "$DATA/$id" 2>/dev/null || true
    fi
  done
  pass "models copied from $SPEECH_MODELS_SRC"
else
  for id in parakeet-tdt-0.6b-v3 kokoro-82m-v1.0; do api POST "speech/models/$id/download" >/dev/null; done
  for i in $(seq 1 360); do
    states=$(api GET speech/models | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).models.filter(m=>!m.gpu).map(m=>m.state+(m.error?":"+m.error:"")).join(" ")))')
    case "$states" in *downloading*) sleep 5 ;; *) break ;; esac
  done
  [ "$states" = "ready ready" ] && pass "both models downloaded and verified by the gateway" || fail "model states: $states"
fi
docker exec "$SPEECH" sh -c 'touch /models/x' 2>/dev/null && fail "models are writable in speech" || pass "models are read-only in the speech container"
docker exec "$SERVER" sh -c 'ls /speech /models' >/dev/null 2>&1 && fail "the agent's container sees the models" || pass "the agent's container doesn't mount them"

service=$(api GET speech/models | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s).service;console.log(v.provider+" "+(v.active||[]).sort().join(","))})')
[ "$service" = "cpu kokoro-82m-v1.0,parakeet-tdt-0.6b-v3" ] && pass "no GPU here: the CUDA build runs the int8 models on the CPU ($service)" || fail "service: $service"
docker exec "$SPEECH" /opt/speech/venv/bin/python -c "import sherpa_onnx" 2>&1 && pass "the speech engine imports" || fail "sherpa_onnx doesn't import"

echo "3. Speech-to-text through the gateway"
api PUT stt '{"provider":"builtin"}' >/dev/null
text=$(curl -s -X POST "$URL/clank/api/stt/transcribe" -H 'x-clank: 1' -H 'content-type: audio/wav' --data-binary @"$HERE/fixtures/hello.wav")
echo "$text" | grep -qi hello && pass "transcribed: $text" || fail "transcription: $text"
echo "$text" | grep -q '"model":"' && pass "the reply says which model heard it" || fail "no model in: $text"
sleep 1
docker logs "$SPEECH" 2>&1 | grep -q 'self-check .*heard' && pass "the model proved itself on the fixed clip" || fail "no self-check in the speech log"

# Every downloaded STT model, asked for by name. The GPU picks whisper and CI has no GPU, so
# without this the model that broke is the one nobody runs.
for id in $(api GET speech/models | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).models.filter(m=>m.kind==="stt"&&m.state==="ready").map(m=>m.id).join(" ")))'); do
  one=$(curl -s -X POST "$URL/clank/api/stt/transcribe?model=$id" -H 'x-clank: 1' -H 'content-type: audio/wav' --data-binary @"$HERE/fixtures/hello.wav")
  echo "$one" | grep -qi hello && pass "$id: $one" || fail "$id: $one"
done
api PUT stt '{"provider":"off"}' >/dev/null
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/clank/api/stt/transcribe" -H 'x-clank: 1' -H 'content-type: audio/wav' --data-binary @"$HERE/fixtures/hello.wav")
[ "$code" = 404 ] && pass "off means off ($code)" || fail "STT off answered $code"

if curl -s "$URL/clank/api/settings" | grep -q '"tts"'; then
  echo "4. Text-to-speech, and back"
  api PUT tts '{"provider":"builtin","voice":"af_heart","speed":1}' >/dev/null
  tmp=$(mktemp -d)
  code=$(curl -s -o "$tmp/out.wav" -w '%{http_code} %{content_type}' -X POST "$URL/clank/api/tts" -H 'x-clank: 1' -H 'content-type: application/json' -d '{"text":"Testing one two three."}')
  secs=$(node -e "const b=require('fs').readFileSync('$tmp/out.wav');console.log(b.toString('ascii',0,4)==='RIFF'?(b.readUInt32LE(40)/b.readUInt32LE(28)).toFixed(2):0)")
  [ "${code%% *}" = 200 ] && node -e "process.exit($secs > 1 ? 0 : 1)" && pass "a WAV of ${secs}s ($code)" || fail "TTS: $code, ${secs}s"
  api PUT stt '{"provider":"builtin"}' >/dev/null
  back=$(curl -s -X POST "$URL/clank/api/stt/transcribe" -H 'x-clank: 1' -H 'content-type: audio/wav' --data-binary @"$tmp/out.wav")
  echo "$back" | grep -Eqi 'testing.*(one|1).*(two|2).*(three|3)' && pass "round trip: $back" || fail "round trip: $back"
  api PUT stt '{"provider":"off"}' >/dev/null
  api PUT tts '{"provider":"off"}' >/dev/null
  rm -rf "$tmp"
fi

echo
[ "$failures" = 0 ] && echo "All speech checks passed." || echo "$failures check(s) failed."
exit $((failures > 0))
