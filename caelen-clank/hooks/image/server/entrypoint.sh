#!/bin/sh
# Starts opencode's server as uid 1000. Creates the folders the app's volumes need on a first
# start, seeds opencode.json and the git config once, prints the sandbox self-check, then
# replaces itself with opencode.
set -eu

mkdir -p /config/opencode /config/data /config/state /config/secrets \
  /home/oc/.cache /opt/packages/python /opt/packages/npm /opt/packages/bun /opt/packages/cargo /opt/packages/go /opt/packages/uv /opt/packages/mamba /opt/packages/bin /opt/packages/packs /opt/packages/mise /config/state/requests /config/state/memory /config/state/watch /config/clank /config/plugins
chmod 0700 /config/secrets 2>/dev/null || true
# Chat sessions work here, away from the repos: uploads in, files the model writes out.
mkdir -p /workspace/.chats/uploads /workspace/.chats/files

[ -f /config/opencode/opencode.json ] || cp /opt/clank/opencode.default.json /config/opencode/opencode.json

if [ ! -f /config/gitconfig ]; then
  # The gateway rewrites this at its start, with each remote reached through it (tokens added
  # there, never stored here: gateway/sandboxproxy.mjs).
  cat > /config/gitconfig <<'CFG'
[init]
	defaultBranch = main
[safe]
	directory = /workspace/*
CFG
fi

/usr/local/bin/clank-selfcheck || true

exec /usr/local/bin/opencode "$@"
