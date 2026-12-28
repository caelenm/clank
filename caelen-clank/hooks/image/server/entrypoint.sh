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

# A newer opencode changes the session database for good, so keep a copy from before (docs/recovery.md).
/usr/local/bin/clank-db-backup || exit 1

# opencode's experiments are off (patches/0020) but this one, which clank has always run with: file and shell tools are
# used from one `execute` script, which batches work and sends about a third less fixed text with every request. Set
# here, not in the compose files, so an install that manages its own gets it too.
OPENCODE_FLAGS="full_codemode${OPENCODE_FLAGS:+,$OPENCODE_FLAGS}"
export OPENCODE_FLAGS

# Counts processes and ends what chats left running. Before opencode, as a child of this shell, which becomes opencode:
# that is how it knows which process opencode is.
/usr/local/bin/node /opt/clank/clank-procs.mjs watch &

# Go on with turns a crash or a restart cut off, and journal file edits (patches/0017). Safe because this
# container is the only server on this database, and compose stops the old one before it starts a new one.
# Set here and not in the image's environment, so an opencode the agent starts doesn't do it too.
OPENCODE_RESUME_ON_BOOT=1 exec /usr/local/bin/opencode "$@"
