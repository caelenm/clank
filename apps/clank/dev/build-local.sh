#!/bin/sh
# Builds clank's three images on this machine (what Umbrel does on install, via compose).
#   apps/clank/dev/build-local.sh [server|gateway|egress ...]
# Behind a TLS-intercepting proxy, set EXTRA_CA to its CA bundle; proxy variables are passed through.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
targets=${*:-egress gateway speech server}
for t in $targets; do
  case $t in server) tag=clank:local ;; *) tag=clank-$t:local ;; esac
  set -- --target "$t" -t "$tag"
  if [ -n "${EXTRA_CA:-}" ]; then set -- "$@" --secret "id=extra_ca,src=$EXTRA_CA"; fi
  for v in HTTPS_PROXY https_proxy NO_PROXY no_proxy; do
    eval "val=\${$v:-}"
    if [ -n "$val" ]; then set -- "$@" --build-arg "$v=$val"; fi
  done
  echo "== $tag"
  docker build --network host "$@" "$ROOT"
done
