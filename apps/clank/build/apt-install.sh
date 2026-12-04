#!/bin/sh
# apt-get install for the image builds. When the build gets a CA as the secret "extra_ca" (a build
# behind a TLS-intercepting proxy), apt switches to HTTPS mirrors and trusts that CA. Otherwise it
# is a plain apt-get install.
set -eu
if [ -f /run/secrets/extra_ca ]; then
  sed -i -E 's#http://(archive|security|ports)\.ubuntu\.com#https://\1.ubuntu.com#g' /etc/apt/sources.list.d/ubuntu.sources
  # apt fetches as the _apt user, which can't read the secret itself.
  install -m 0644 /run/secrets/extra_ca /tmp/clank-extra-ca.crt
  echo 'Acquire::https::CaInfo "/tmp/clank-extra-ca.crt";' > /etc/apt/apt.conf.d/99clank-ca
fi
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@"
rm -rf /var/lib/apt/lists/* /etc/apt/apt.conf.d/99clank-ca /tmp/clank-extra-ca.crt
