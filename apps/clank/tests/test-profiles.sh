#!/usr/bin/env bash
# Validate interpolation without pulling images or starting containers.
set -euo pipefail
cd "$(dirname "$0")/../../.."
unset COMPOSE_PROFILES CLANK_SERVER_IMAGE
export APP_PASSWORD=test CLANK_VERSION=0 CLANK_HOST_TOKEN=test CLANK_ALLOWED_HOSTS=localhost
export CLANK_HOST_IP=172.30.85.1 CLANK_SUBNET=172.30.85.0/24
envfile=$(mktemp)
trap 'rm -f "$envfile"' EXIT
for platform in mac windows docker linux docker-gpu; do
  case $platform in
    linux) files=(-f mac/docker-compose.yml -f linux/docker-compose.linux.yml -f linux/docker-compose.gpu.yml) ;;
    docker-gpu) files=(-f docker/docker-compose.yml -f docker/docker-compose.gpu.yml) ;;
    *) files=(-f "$platform/docker-compose.yml") ;;
  esac
  for variant in server-core server; do
  for profile in core voice; do
    printf 'COMPOSE_PROFILES=%s\nCLANK_SERVER_IMAGE=%s\n' "$profile" "$variant" > "$envfile"
    config=$(docker compose -p clank --env-file "$envfile" "${files[@]}" config --format json)
    python3 -c '
import json, sys
s = json.load(sys.stdin)["services"]
assert {"server","gateway","egress","mcp","init"} <= set(s)
assert ("speech" in s) == (sys.argv[1] == "voice")
assert s["gateway"]["environment"]["CLANK_PROFILES"] == sys.argv[1]
assert s["gateway"]["environment"]["CLANK_SERVER_IMAGE"] == sys.argv[2]
assert s["server"]["image"] == s["mcp"]["image"]
assert s["server"]["image"].endswith("/clank-"+sys.argv[2]+":0")
' "$profile" "$variant" <<< "$config"
  done
  done
  echo "$platform core and voice passed"
done
