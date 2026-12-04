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

Branches: `umbrel` (the Umbrel app), `windows` (Docker Desktop on Windows), `mac` (Docker
Desktop on a Mac) and `linux` (Docker Engine on Linux, sharing the Mac app's scripts). The apps
open clank's UI in its own app window.
