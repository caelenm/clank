#!/bin/sh
# Runs Squid in the foreground as uid 1000 and reloads it when the gateway rewrites the rules.
set -eu
RULES_DIR=/etc/clank-egress
RULES=$RULES_DIR/rules.conf
CONF=/tmp/squid.conf

# The rules volume is read-only here. Until the gateway has written it, deny everything.
LOG_DIR=/var/log/clank-egress
DENIED=$LOG_DIR/denied.log
render() {
  if [ -s "$RULES" ]; then src=$RULES; else src=/etc/squid/clank-default-rules.conf; fi
  if [ -w "$LOG_DIR" ]; then log='s|^#DENIED_LOG ||'; else log='/^#DENIED_LOG /d'; fi
  sed -e "s|^include /etc/clank-egress/rules.conf|include $src|" -e "$log" /etc/squid/clank.conf > "$CONF.new"
  mv "$CONF.new" "$CONF"
}

# Keeps the refusals log small: the newest 300 lines, then Squid reopens it.
trim() {
  [ -f "$DENIED" ] || return 0
  [ "$(wc -c < "$DENIED")" -gt 262144 ] || return 0
  tail -n 300 "$DENIED" > /tmp/denied.tmp && cat /tmp/denied.tmp > "$DENIED.new" && mv "$DENIED.new" "$DENIED"
  squid -k rotate -f "$CONF" 2>/dev/null || true
}

stamp() { [ -f "$RULES" ] && cksum < "$RULES" || echo none; }

# Squid's way to the user's SOCKS5 proxy (Settings → Internet & sandbox), on loopback. It always runs
# and refuses everything until the gateway has written socks.json.
while :; do clank-socks || true; sleep 1; done &

render
squid -N -f "$CONF" &
pid=$!
trap 'kill -TERM $pid 2>/dev/null; wait $pid; exit 0' TERM INT

last=$(stamp)
n=0
while kill -0 "$pid" 2>/dev/null; do
  sleep 1
  n=$((n + 1))
  [ $((n % 60)) = 0 ] && trim
  now=$(stamp)
  if [ "$now" != "$last" ]; then
    last=$now
    render
    if squid -k parse -f "$CONF" >/dev/null 2>&1; then
      squid -k reconfigure -f "$CONF" && echo "clank-egress: rules reloaded"
    else
      echo "clank-egress: new rules do not parse, keeping the old ones" >&2
      squid -k parse -f "$CONF" 2>&1 | tail -5 >&2 || true
    fi
  fi
done
wait "$pid"
