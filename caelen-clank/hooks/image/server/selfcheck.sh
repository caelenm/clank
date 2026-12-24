#!/bin/bash
# Prints the sandbox's state to the app log on every start (some hosts, like Umbrel, have no shell, but their
# Troubleshoot page shows these lines). Never fails the start.
say() { printf 'CLANK-SELFCHECK: %s\n' "$*"; }

say "uid $(id -u) gid $(id -g)$( [ "$(id -u)" = 0 ] && echo ' -- ROOT, this is wrong')"
if [ -e /var/run/docker.sock ] || [ -e /run/docker.sock ]; then say "docker socket: PRESENT -- this is wrong"; else say "docker socket: absent"; fi
n=$(find / -xdev -perm /6000 -type f 2>/dev/null | wc -l)
say "setuid/setgid files: $n"
caps=$(awk '/^CapEff/ {print $2}' /proc/self/status)
say "effective capabilities: $caps"
if awk 'NR > 1 && $2 == "00000000" { f = 1 } END { exit !f }' /proc/net/route; then
  say "default route: PRESENT"
else
  say "default route: none"
fi
if timeout 3 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null; then
  say "direct internet (1.1.1.1:443): REACHABLE -- this is wrong"
else
  say "direct internet (1.1.1.1:443): blocked"
fi
# Names outside Docker don't resolve here (Docker doesn't forward queries from an internal network),
# so DNS can't carry data out around the proxy. If this ever resolves, it can.
if timeout 3 getent hosts example.com >/dev/null 2>&1; then
  say "external DNS (example.com): RESOLVES -- this is wrong, DNS bypasses the proxy"
else
  say "external DNS (example.com): none"
fi
say "proxy: ${HTTPS_PROXY:-unset}"
# patches/0006: the API answers only the gateway, so the password in this environment is no use here.
say "api peers: ${OPENCODE_API_ALLOWED_PEERS:-ANY -- the agent could use the opencode API}"
n=$(find /config/secrets -maxdepth 1 -type f 2>/dev/null | wc -l)
say "secrets the agent can read in /config/secrets: $n$( [ "$n" != 0 ] && echo ' (the gateway moves them out when it starts)')"
exit 0
