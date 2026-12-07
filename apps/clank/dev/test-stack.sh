#!/bin/sh
# Runs the real caelen-clank/docker-compose.yml locally, with tests/docker-compose.test.yml standing
# in for Umbrel (app proxy, a fake internet, a mock LLM). Needs the images from dev/build-local.sh.
#
#   apps/clank/dev/test-stack.sh up | down | reset | logs [service]
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$ROOT/../.."
export APP_DATA_DIR="$ROOT/tests/.appdata"
export APP_PASSWORD="${APP_PASSWORD:-clank-test-password}"
compose() { docker compose -p caelen-clank -f "$REPO/caelen-clank/docker-compose.yml" -f "$ROOT/tests/docker-compose.test.yml" "$@"; }

case "${1:-up}" in
  up)
    # Umbrel creates these from the package's data/ folder, owned by uid 1000.
    for d in workspace config home packages gateway egress egress-log speech memory policy mcp-secrets mcp-home; do mkdir -p "$APP_DATA_DIR/data/$d"; done
    chown -R 1000:1000 "$APP_DATA_DIR/data" 2>/dev/null || sudo -n chown -R 1000:1000 "$APP_DATA_DIR/data"
    mkdir -p "$APP_DATA_DIR/hooks/image"
    compose up -d --no-build
    # The stand-ins read their scripts at start; pick up edits to them.
    compose restart llm web >/dev/null 2>&1 || true
    echo "clank on http://127.0.0.1:${TEST_PORT:-8517}"
    ;;
  down) compose down ;;
  reset) compose down -v; rm -rf "$APP_DATA_DIR" 2>/dev/null || sudo -n rm -rf "$APP_DATA_DIR" ;;
  logs) shift; compose logs --no-color "$@" ;;
  *) echo "usage: $0 up|down|reset|logs" >&2; exit 2 ;;
esac
