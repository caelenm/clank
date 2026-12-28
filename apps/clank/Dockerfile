# clank: four images from one build context, chosen with --target.
#
#   server   opencode (pinned upstream + patches/) and the agent's toolchain. No root, ever.
#   gateway  the web UI and a small Node gateway in front of the server's API.
#   egress   Squid: the server's only way out.
#   speech   local speech-to-text and text-to-speech (sherpa-onnx on the CPU), gateway-only.
#
# Umbrel builds these on the box from caelen-clank/hooks/image (see umbrel/docker-compose.yml).
# Locally: docker build --target server -t clank:local apps/clank   (and gateway / egress)
#
# Behind a TLS-intercepting proxy, pass its CA as a build secret:
#   docker build --secret id=extra_ca,src=/path/ca.crt ...

ARG BUN_IMAGE=oven/bun:1.4.4-debian@sha256:93d5032fe06d163427822dc1598f420363759bb18155c9cc90eb1be05a64a19e
ARG NODE_IMAGE=node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9
ARG UBUNTU_IMAGE=ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b
ARG MAMBA_IMAGE=mambaorg/micromamba:2.10.0-debian12-slim@sha256:bd7f1077166c1c71e9375a0e54835f151d5f216b96301b75f888c53c46d8e78b
# The official Go release, unpacked in /usr/local/go of the official image (amd64 and arm64).
ARG GO_IMAGE=golang:1.27.4-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34

# ---------------------------------------------------------------------------------------------
# upstream: the pinned opencode release, our patches, and the clank-web package in its workspace
FROM ${BUN_IMAGE} AS bun
FROM ${UBUNTU_IMAGE} AS upstream
COPY build/apt-install.sh /usr/local/sbin/apt-install
RUN --mount=type=secret,id=extra_ca,required=false apt-install git ca-certificates unzip
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /src
COPY UPSTREAM /src/UPSTREAM
RUN --mount=type=secret,id=extra_ca,required=false \
    set -eu; \
    if [ -f /run/secrets/extra_ca ]; then export GIT_SSL_CAINFO=/run/secrets/extra_ca; fi; \
    repo=$(sed -n 's/^repo=//p' UPSTREAM); tag=$(sed -n 's/^tag=//p' UPSTREAM); commit=$(sed -n 's/^commit=//p' UPSTREAM); \
    git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$tag" "$repo" opencode; \
    actual=$(git -C opencode rev-parse HEAD); \
    [ "$actual" = "$commit" ] || { echo "upstream $tag is $actual, expected $commit" >&2; exit 1; }
COPY patches /src/patches
RUN set -eu; cd opencode; for p in ../patches/*.patch; do echo "applying $p"; git apply --whitespace=nowarn "$p"; done; rm -rf .git
COPY web /src/opencode/packages/clank-web
# Only the CLI (server) and clank-web workspaces: a third of the full install, and none of the
# desktop app's git-hosted dependencies. Adding clank-web changes the lockfile, so not frozen.
RUN --mount=type=secret,id=extra_ca,required=false \
    --mount=type=cache,target=/root/.bun/install/cache \
    set -eu; \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca SSL_CERT_FILE=/run/secrets/extra_ca; fi; \
    cd opencode; \
    bun install --filter '@opencode/cli' --filter '@clank/web' --ignore-scripts

# ---------------------------------------------------------------------------------------------
# web: the browser UI bundle
FROM upstream AS web
RUN cd opencode/packages/clank-web && bun run typecheck && bun run build

# ---------------------------------------------------------------------------------------------
# gateway: serves the UI, proxies /api to the server with its password, runs Settings routes
FROM ${NODE_IMAGE} AS gateway
RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + 2>/dev/null || true; \
    rm -f /usr/bin/su /bin/su
WORKDIR /app
COPY gateway/*.mjs gateway/*.json /app/
COPY packs/ /app/packs/
COPY --from=web /src/opencode/packages/clank-web/dist /app/web
COPY LICENSE.opencode /app/LICENSE.opencode
USER 1000:1000
ENV NODE_ENV=production CLANK_WEB_ROOT=/app/web
EXPOSE 8080
CMD ["node", "/app/gateway.mjs"]

# ---------------------------------------------------------------------------------------------
# egress: Squid as uid 1000, and clank-socks for the SOCKS5 setting. Rules come from
# /etc/clank-egress (written by the gateway).
FROM ${GO_IMAGE} AS socks
WORKDIR /src
COPY egress/socks/ ./
RUN CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -ldflags='-s -w' -o /clank-socks .

FROM ${UBUNTU_IMAGE} AS egress
COPY build/apt-install.sh /usr/local/sbin/apt-install
RUN --mount=type=secret,id=extra_ca,required=false apt-install squid ca-certificates \
    && rm -f /usr/local/sbin/apt-install /usr/bin/su /bin/su \
    && find / -xdev -perm /6000 -type f -exec chmod a-s {} + \
    && (userdel -r ubuntu 2>/dev/null || true)
COPY egress/squid.conf /etc/squid/clank.conf
COPY egress/default-rules.conf /etc/squid/clank-default-rules.conf
COPY egress/entrypoint.sh /usr/local/bin/clank-egress
COPY --from=socks /clank-socks /usr/local/bin/clank-socks
RUN chmod 0755 /usr/local/bin/clank-egress
USER 1000:1000
EXPOSE 3128
CMD ["/usr/local/bin/clank-egress"]

# ---------------------------------------------------------------------------------------------
# speech: Parakeet (speech-to-text) and Kokoro (text-to-speech) through sherpa-onnx, on the CPU.
# The models aren't in the image: the gateway downloads them on request into data/speech, which
# is mounted here read-only. Python packages are pinned by hash (speech/requirements.txt).
FROM ${UBUNTU_IMAGE} AS speech
COPY build/apt-install.sh /usr/local/sbin/apt-install
RUN --mount=type=secret,id=extra_ca,required=false apt-install python3 python3-venv ffmpeg ca-certificates \
    && rm -f /usr/local/sbin/apt-install
COPY speech/requirements.txt /opt/speech/requirements.txt
# The clip every model has to transcribe before it answers (speech/server.py, Lazy._open).
COPY speech/selftest.wav /opt/speech/selftest.wav
RUN --mount=type=secret,id=extra_ca,required=false set -eu; \
    if [ -f /run/secrets/extra_ca ]; then export PIP_CERT=/run/secrets/extra_ca; fi; \
    python3 -m venv /opt/speech/venv; \
    /opt/speech/venv/bin/pip install --no-cache-dir --disable-pip-version-check --only-binary=:all: --require-hashes -r /opt/speech/requirements.txt
COPY speech/server.py /opt/speech/server.py
RUN (userdel -r ubuntu 2>/dev/null || true) \
    && groupadd -g 1000 speech && useradd -u 1000 -g 1000 -d /nonexistent -s /usr/sbin/nologin -M speech \
    && mkdir -p /models && rm -f /usr/bin/su /bin/su \
    && find / -xdev -perm /6000 -type f -exec chmod a-s {} + \
    && test -z "$(find / -xdev -perm /6000 -type f)"
USER 1000:1000
# The CUDA libraries from the nvidia-* wheels (x86-64); the driver's own libcuda comes from the
# NVIDIA container runtime when clank is given the GPU.
ENV LD_LIBRARY_PATH=/opt/speech/venv/lib/python3.12/site-packages/nvidia/cuda_runtime/lib:/opt/speech/venv/lib/python3.12/site-packages/nvidia/cublas/lib:/opt/speech/venv/lib/python3.12/site-packages/nvidia/cudnn/lib:/opt/speech/venv/lib/python3.12/site-packages/nvidia/cufft/lib:/opt/speech/venv/lib/python3.12/site-packages/nvidia/curand/lib:/opt/speech/venv/lib/python3.12/site-packages/nvidia/cuda_nvrtc/lib:/opt/speech/venv/lib/python3.12/site-packages/nvidia/nvjitlink/lib
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 CLANK_SPEECH_MODELS=/models PORT=8000
EXPOSE 8000
CMD ["/opt/speech/venv/bin/python", "/opt/speech/server.py"]

# ---------------------------------------------------------------------------------------------
# server: opencode plus the tools agents expect, so common projects build with internet off.
# Pictures work offline too: Pillow and matplotlib, Graphviz (dot), and rsvg-convert (SVG to PNG
# or PDF without a browser), which the built-in diagram-design skill uses for its PNGs.
# Ubuntu 24.04 LTS userland; Node, Bun, Go and micromamba come from their own pinned images,
# Rust from rustup, uv and ruff from PyPI, TypeScript and prettier from npm, all pinned.
# Everything here is installed at build time, as root, before the user exists. At run time
# nothing is root: more packages go to /opt/packages (pip --user, npm -g, cargo install,
# uv tool install, micromamba install -c conda-forge).
FROM ${NODE_IMAGE} AS node
FROM ${MAMBA_IMAGE} AS mamba
FROM ${GO_IMAGE} AS go
FROM ${UBUNTU_IMAGE} AS server-core
# LaTeX for theses and papers (texlive-latex-extra, texlive-science, biblatex + biber, ~0.7 GB more):
# build with --build-arg TEX_EXTRA=true (docker-compose.yml sets it).
# GUI testing: a virtual screen (Xvfb, Openbox), xdotool, AT-SPI, screenshots and noVNC for the
# Display panel (~250 MB more). These need system packages, so they're a build option, not a pack.
ARG GUI_TEST=false
ARG RUSTUP_VERSION=1.29.3
ARG RUST_VERSION=1.100.0
ARG UV_VERSION=0.13.9
ARG RUFF_VERSION=0.17.6
ARG TYPESCRIPT_VERSION=7.0.2
ARG PRETTIER_VERSION=3.10.1
COPY build/apt-install.sh /usr/local/sbin/apt-install
RUN --mount=type=secret,id=extra_ca,required=false set -eu; \
    pkgs="ca-certificates curl git git-lfs ripgrep fd-find universal-ctags build-essential pkg-config libssl-dev \
          xz-utils unzip zip procps jq tini less file patch sqlite3 iproute2 lsof \
          python3 python3-venv python3-dev python3-pip \
          python3-pil python3-matplotlib graphviz librsvg2-bin fonts-dejavu-core"; \
    if [ "$GUI_TEST" = true ]; then pkgs="$pkgs xvfb openbox xdotool x11vnc novnc websockify scrot dbus-x11 at-spi2-core python3-pyatspi x11-utils fonts-dejavu-core"; fi; \
    apt-install $pkgs; \
    ln -s /usr/bin/fdfind /usr/local/bin/fd; \
    rm -f /usr/local/sbin/apt-install
# Rust: stable through rustup, minimal profile plus rustfmt and clippy, in a read-only toolchain.
ENV RUSTUP_HOME=/opt/rust/rustup
RUN --mount=type=secret,id=extra_ca,required=false set -eu; \
    if [ -f /run/secrets/extra_ca ]; then export SSL_CERT_FILE=/run/secrets/extra_ca CURL_CA_BUNDLE=/run/secrets/extra_ca; fi; \
    url="https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/$(uname -m)-unknown-linux-gnu/rustup-init"; \
    curl -fsSL "$url" -o /tmp/rustup-init; \
    echo "$(curl -fsSL "$url.sha256" | cut -d' ' -f1)  /tmp/rustup-init" | sha256sum -c -; \
    chmod +x /tmp/rustup-init; \
    CARGO_HOME=/opt/rust/cargo /tmp/rustup-init -y --no-modify-path --profile minimal \
        --default-toolchain "$RUST_VERSION" --component rustfmt,clippy; \
    rm -rf /tmp/rustup-init /opt/rust/cargo/registry; \
    chmod -R a+rX /opt/rust
# Go: the official release. GOTOOLCHAIN=local (below) keeps it from fetching newer toolchains.
COPY --from=go /usr/local/go /usr/local/go
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack
# uv and ruff (Python), TypeScript and prettier (JS/TS, HTML, CSS), installed system-wide.
RUN --mount=type=secret,id=extra_ca,required=false set -eu; \
    if [ -f /run/secrets/extra_ca ]; then export PIP_CERT=/run/secrets/extra_ca NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    python3 -m venv /opt/clank/pytools; \
    /opt/clank/pytools/bin/pip install --no-cache-dir --disable-pip-version-check "uv==$UV_VERSION" "ruff==$RUFF_VERSION"; \
    ln -s /opt/clank/pytools/bin/uv /opt/clank/pytools/bin/uvx /opt/clank/pytools/bin/ruff /usr/local/bin/; \
    npm install -g --prefix /usr/local --no-audit --no-fund "typescript@$TYPESCRIPT_VERSION" "prettier@$PRETTIER_VERSION"; \
    rm -rf /root/.npm /root/.cache
# The Fetch tool server (Settings → Tools), installed here rather than by uvx on first use: uvx's
# download made the first start slow enough that opencode's protocol probe timed out and fell back
# to the old initialize handshake, which the server then refused. It also works with internet off.
ARG MCP_FETCH_VERSION=2026.11.18
RUN --mount=type=secret,id=extra_ca,required=false set -eu; \
    if [ -f /run/secrets/extra_ca ]; then export SSL_CERT_FILE=/run/secrets/extra_ca; fi; \
    UV_TOOL_DIR=/opt/clank/mcp-tools UV_TOOL_BIN_DIR=/opt/clank/mcp-bin UV_PYTHON_INSTALL_DIR=/opt/clank/mcp-python UV_NO_CACHE=1 \
      uv tool install --quiet "mcp-server-fetch==$MCP_FETCH_VERSION"; \
    chmod -R a+rX /opt/clank/mcp-tools /opt/clank/mcp-bin; \
    test -x /opt/clank/mcp-bin/mcp-server-fetch
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx
COPY --from=mamba /bin/micromamba /usr/local/bin/micromamba
# mise, for the language versions a repo pins (.tool-versions, .nvmrc, rust-toolchain.toml…),
# from conda-forge at a pinned version; its downloads land in /opt/packages/mise.
ARG MISE_VERSION=2026.11.13
RUN --mount=type=secret,id=extra_ca,required=false set -eu; \
    ssl=""; if [ -f /run/secrets/extra_ca ]; then ssl="--ssl-verify /run/secrets/extra_ca"; fi; \
    MAMBA_ROOT_PREFIX=/tmp/mamba micromamba create -y -q $ssl -p /opt/mise -c conda-forge --override-channels "mise=$MISE_VERSION"; \
    ln -s /opt/mise/bin/mise /usr/local/bin/mise; rm -rf /tmp/mamba /opt/mise/pkgs; mise --version
COPY --from=upstream /src/opencode /opt/clank/opencode
COPY --from=upstream /src/UPSTREAM /opt/clank/UPSTREAM
COPY LICENSE.opencode /opt/clank/LICENSE.opencode
COPY server/opencode /usr/local/bin/opencode
COPY server/entrypoint.sh /usr/local/bin/clank-server
COPY server/selfcheck.sh /usr/local/bin/clank-selfcheck
COPY server/db-backup.sh /usr/local/bin/clank-db-backup
COPY server/clank-display /usr/local/bin/clank-display
COPY server/clank-browser /usr/local/bin/clank-browser
COPY server/opencode.default.json /opt/clank/opencode.default.json
# System-level opencode config (read before the user's, not writable by the agent): the
# clank MCP server (share_file, env_status, pack and egress requests, the offline library) and
# clank's instructions.
# What makes a shared web page self-contained; the gateway uses the same (imported as ../gateway, as in the repository).
COPY gateway/htmlbundle.mjs /opt/gateway/
COPY server/clank-mcp.mjs server/proxied.mjs server/kiwix.mjs server/outline.mjs server/clank-mcp-host.mjs /opt/clank/
# Packs: clank-pack and the manifests it may install (Settings → Packs).
COPY server/clank-pack.mjs /opt/clank/clank-pack.mjs
# The side panel's editor saves through this, in the agent's container.
COPY server/clank-files.mjs /opt/clank/clank-files.mjs
# Counts the container's processes and ends what chats left running (started by the entrypoint).
COPY server/clank-procs.mjs /opt/clank/clank-procs.mjs
# Settings → Storage: the home and package volumes, which only this container has.
COPY server/clank-store.mjs /opt/clank/clank-store.mjs
# The Preview tab: dev servers for the project, and the agent's optional tool for them.
COPY server/clank-preview.mjs server/clank-preview-mcp.mjs server/clank-browser-relay.mjs /opt/clank/
COPY packs/ /opt/clank/packs/
COPY server/etc-opencode/ /etc/opencode/
# The user exists from the first process on. No sudo/su/gosu, and no setuid or setgid file anywhere.
RUN chmod 0755 /usr/local/bin/opencode /usr/local/bin/clank-server /usr/local/bin/clank-selfcheck /usr/local/bin/clank-db-backup /usr/local/bin/clank-display /usr/local/bin/clank-browser \
    && printf '#!/bin/sh\nexec /usr/local/bin/node /opt/clank/clank-pack.mjs "$@"\n' > /usr/local/bin/clank-pack && chmod 0755 /usr/local/bin/clank-pack \
    && printf '#!/bin/sh\nexec /usr/local/bin/node /opt/clank/clank-preview.mjs "$@"\n' > /usr/local/bin/clank-preview && chmod 0755 /usr/local/bin/clank-preview \
    && printf '#!/bin/sh\nexec /usr/local/bin/node /opt/clank/clank-files.mjs "$@"\n' > /usr/local/bin/clank-files && chmod 0755 /usr/local/bin/clank-files \
    && printf '#!/bin/sh\nexec /usr/local/bin/node /opt/clank/clank-store.mjs "$@"\n' > /usr/local/bin/clank-store && chmod 0755 /usr/local/bin/clank-store \
    && chmod -R a+rX /etc/opencode /opt/gateway /opt/clank/clank-mcp.mjs /opt/clank/proxied.mjs /opt/clank/kiwix.mjs /opt/clank/outline.mjs /opt/clank/clank-mcp-host.mjs /opt/clank/clank-pack.mjs /opt/clank/clank-files.mjs /opt/clank/clank-procs.mjs /opt/clank/clank-store.mjs /opt/clank/clank-preview.mjs /opt/clank/clank-preview-mcp.mjs /opt/clank/clank-browser-relay.mjs /opt/clank/packs \
    && (userdel -r ubuntu 2>/dev/null || true) \
    && groupadd -g 1000 oc && useradd -u 1000 -g 1000 -d /home/oc -s /bin/bash -M oc \
    && mkdir -p /workspace /config /home/oc /opt/packages \
    && chown 1000:1000 /workspace /config /home/oc /opt/packages \
    && rm -f /usr/bin/su /bin/su /usr/bin/sudo /usr/sbin/gosu \
    && find / -xdev -perm /6000 -type f -exec chmod a-s {} + \
    && test -z "$(find / -xdev -perm /6000 -type f)"
ENV HOME=/home/oc \
    USER=oc \
    SHELL=/bin/bash \
    XDG_CONFIG_HOME=/config \
    XDG_DATA_HOME=/config/data \
    XDG_STATE_HOME=/config/state \
    XDG_CACHE_HOME=/home/oc/.cache \
    GIT_CONFIG_GLOBAL=/config/gitconfig \
    PYTHONUSERBASE=/opt/packages/python \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    UV_TOOL_DIR=/opt/packages/uv/tools \
    UV_TOOL_BIN_DIR=/opt/packages/uv/bin \
    UV_PYTHON_INSTALL_DIR=/opt/packages/uv/python \
    npm_config_prefix=/opt/packages/npm \
    BUN_INSTALL=/opt/packages/bun \
    CARGO_HOME=/opt/packages/cargo \
    GOPATH=/opt/packages/go \
    GOTOOLCHAIN=local \
    MAMBA_ROOT_PREFIX=/opt/packages/mamba \
    MISE_DATA_DIR=/opt/packages/mise \
    GRADLE_USER_HOME=/opt/packages/gradle \
    MISE_CACHE_DIR=/home/oc/.cache/mise \
    MISE_STATE_DIR=/config/state/mise \
    CONDA_PREFIX=/opt/packages/mamba \
    PATH=/opt/packages/bin:/opt/packages/mise/shims:/opt/packages/python/bin:/opt/packages/uv/bin:/opt/packages/npm/bin:/opt/packages/bun/bin:/opt/packages/cargo/bin:/opt/packages/go/bin:/opt/packages/mamba/bin:/opt/rust/cargo/bin:/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    OPENCODE_DISABLE_MODELS_FETCH=1 \
    OPENCODE_DISABLE_FREE_MODELS=1 \
    OPENCODE_OUTLINE_MODULE=/opt/clank/outline.mjs \
    OPENCODE_MAX_IMAGES=8 \
    OPENCODE_AUTOMATION_POLICY=/etc/clank-policy/automations.json \
    OPENCODE_DISABLE_AUTOUPDATE=1 \
    OPENCODE_CLIENT=clank
USER 1000:1000
WORKDIR /workspace
EXPOSE 4096
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/clank-server"]
CMD ["serve", "--hostname", "0.0.0.0", "--port", "4096"]

# Full server shares the core image. Keep TeX in the final optional layer.
FROM server-core AS server
ARG TEX_EXTRA=false
USER root
COPY build/apt-install.sh /usr/local/sbin/apt-install
RUN --mount=type=secret,id=extra_ca,required=false set -eu; \
    pkgs="latexmk texlive-latex-base texlive-latex-recommended texlive-fonts-recommended"; \
    if [ "$TEX_EXTRA" = true ]; then pkgs="$pkgs texlive-latex-extra texlive-science texlive-bibtex-extra biber"; fi; \
    HOME=/root USER=root apt-install $pkgs; \
    rm -f /usr/local/sbin/apt-install /usr/bin/su /bin/su /usr/bin/sudo /usr/sbin/gosu; \
    find / -xdev -perm /6000 -type f -exec chmod a-s {} +; \
    test -z "$(find / -xdev -perm /6000 -type f)"
USER 1000:1000
