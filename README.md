# clank

A self-hosted coding agent (opencode, sandboxed in Docker, with a web UI), packaged for
[Umbrel](https://umbrel.com).

- `apps/clank/` — the source: Dockerfile (server, gateway, egress, speech), web UI, gateway, tests.
  See [apps/clank/README.md](apps/clank/README.md).
- `caelen-clank/` — the Umbrel app package (`docker-compose.yml`, `umbrel-app.yml`, and
  `hooks/image`, the build context Umbrel builds on the box).

## Install on Windows

In PowerShell:

```powershell
irm https://raw.githubusercontent.com/caelenm/clank/windows/windows/get.ps1 | iex
```

It installs Docker Desktop if needed, adds clank to the Start menu and opens it. See
[windows/README.md](https://github.com/caelenm/clank/blob/windows/windows/README.md).

## Install on a Mac

In Terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/caelenm/clank/mac/mac/get.sh | bash
```

It installs Docker Desktop if needed, adds Clank to your Applications and opens it. See
[mac/README.md](https://github.com/caelenm/clank/blob/mac/mac/README.md).

## Install on Linux

In a terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/caelenm/clank/linux/linux/get.sh | bash
```

It installs Docker Engine if needed, adds clank to your app menu and opens it. See
[linux/README.md](https://github.com/caelenm/clank/blob/linux/linux/README.md).

## Branches

**Edit `main`.** It is the trunk and holds everything: the shared source and every platform's folder.
`umbrel` (the Umbrel app store installs from it), `windows`, `mac` and `linux` (the install scripts
above fetch from them) are downstreams. When the `clank` workflow passes on `main`,
[downstream.yml](.github/workflows/downstream.yml) merges `main` into each of them and starts their
builds, so a change made once reaches every variation. A conflict opens a pull request instead.
[platform-guard.yml](.github/workflows/platform-guard.yml) refuses shared changes made directly on a
platform branch.

Inside `main`, copies are generated, never edited: `apps/clank/dev/sync-store.sh` writes
`caelen-clank/` from `apps/clank/`, and `mac/docker-compose.yml`, `windows/docker-compose.yml` and
both `VERSION` files from `apps/clank/desktop/docker-compose.yml` and `apps/clank/umbrel/umbrel-app.yml`
(Linux layers over the Mac file). CI fails when a generated file differs from its source.

```sh
apps/clank/dev/sync-store.sh && git add -A
```

The apps open clank's UI in its own app window.
