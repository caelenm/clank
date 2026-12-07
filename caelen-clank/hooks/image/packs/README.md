# Packs

A pack installs a toolchain into `/opt/packages` (the `data/packages` volume) without root and
without rebuilding the image: **Settings → Packs → Install**, or `clank-pack install <id>` in the
agent's container. Each pack is a folder here with a `pack.json`. The gateway and the server
both get a copy of this folder at build time, so the hosts a pack may open come from the image,
never from anything the agent can write.

```json
{
  "id": "java-21",
  "version": "21.0.5-1",
  "title": "Java 21 (Temurin)",
  "description": "One line for the card.",
  "size": "about 200 MB",
  "requires": [],
  "detect": ["pom.xml", "build.gradle*"],
  "egress": ["conda.anaconda.org"],
  "registries": ["repo.maven.apache.org"],
  "install": [
    { "fetch": { "x86_64": "https://…/x64.tar.gz", "aarch64": "https://…/aarch64.tar.gz" },
      "sha256": { "x86_64": "…", "aarch64": "…" }, "unpack": "jdk", "strip": 1 },
    { "conda": ["openjdk=21.0.5"], "prefix": "env" },
    { "run": "yes | sdkmanager --sdk_root=$PACK_DIR 'platform-tools'" }
  ],
  "env": { "JAVA_HOME": "$PACK_DIR/jdk" },
  "bin": ["jdk/bin/java", "jdk/bin/javac"],
  "doctor": ["java -version"],
  "hostActions": [{ "id": "kvm", "optional": true, "why": "the Android emulator" }]
}
```

| Field | Meaning |
|---|---|
| `id`, `version` | Lowercase id; installing a new version replaces the old one only once it works |
| `arch` | Optional: the architectures it works on (`x86_64`, `aarch64`); others get a clear refusal |
| `requires` | Packs installed first; their `env` is part of this pack's |
| `detect` | File globs that suggest a repo needs this pack (project detection) |
| `egress` | Hosts the install downloads from. The gateway opens them in the egress proxy for the length of the install (the *install window*) and closes them after |
| `registries` | Hosts the tools need at build time (Maven, Gradle). Opened in **Registries only** mode, and kept open always if you tick the box on the install card |
| `install` | Steps, in order, run as uid 1000 in `$PACK_DIR` (`/opt/packages/packs/<id>/<version>`) with only the pack's env, `PATH`, `HOME` and the proxy |
| `fetch` | Downloads through the proxy and checks the sha256 **before** anything is unpacked. `unpack` (a folder, `.` for `$PACK_DIR`) with `strip` leading folders, or `to` (a file path) to keep it as it is. A URL or sha256 can be a map by architecture (`x86_64`, `aarch64`) |
| `conda` | `micromamba create -p $PACK_DIR/<prefix>` from conda-forge (or `channel`) |
| `run` | A bash script (`set -eo pipefail`) |
| `env` | Exported by every command of the pack. `$PACK_DIR`, `$ARCH` and `$ARCH_ALT` (x64/arm64) are expanded |
| `bin` | Paths inside the pack. Each gets a shim in `/opt/packages/bin` (first on `PATH`) that sets `env` and execs it, so a new command works in the very next shell |
| `doctor` | Commands that must succeed when the pack works (Settings → Doctor) |
| `hostActions` | What a container can't do for itself: `kvm` (`/dev/kvm`), `memory:<N>g` (a bigger `mem_limit`). Shown with the compose lines to add; never automated |

`/opt/packages/packs/lock.json` records each installed pack's version, downloads and sha256s.
`clank-pack uninstall <id>` removes its folder and shims.
