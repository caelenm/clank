---
name: clank-toolchains
description: Language versions a repo pins (.tool-versions, .nvmrc, .python-version, rust-toolchain.toml) with mise, the GPU (CUDA or CPU builds), and the sandbox's writable paths and package locations. Load it before installing a language version or GPU libraries.
---

# Toolchains in clank

- The system is read-only. Writable: /workspace (repos), /tmp, /home/oc, /config (tools' config:
  `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `GIT_CONFIG_GLOBAL` point there) and /opt/packages
  (`pip install --user`, `npm -g`, `cargo install`, packs).
- A full toolchain is built in (node, bun, python, uv, go, rust, micromamba, mise, sqlite3 and
  more): `env_status` lists it under `builtIn`. Check there before asking for a pack.
- Language versions a repo pins are handled by `mise`, which is installed. `mise install` needs its
  downloads allowed: if it fails, ask the user to use "Install with mise" on the repo's card.
- GPU: `env_status` says which GPU this container was given, if any. With an NVIDIA one
  (`nvidia-smi` works), install CUDA builds (e.g. PyTorch's cu12x wheels); otherwise CPU builds.
- Toolchains that aren't built in (Java, the Android SDK, Chromium) are packs: `pack_request` with
  the id and one sentence of why. The user answers on a card.
