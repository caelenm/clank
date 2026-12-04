# clank

A self-hosted coding agent (opencode, sandboxed in Docker, with a web UI), packaged for
[Umbrel](https://umbrel.com).

- `apps/clank/` — the source: Dockerfile (server, gateway, egress, speech), web UI, gateway, tests.
  See [apps/clank/README.md](apps/clank/README.md).
- `caelen-clank/` — the Umbrel app package (`docker-compose.yml`, `umbrel-app.yml`, and
  `hooks/image`, the build context Umbrel builds on the box).

Branches: `umbrel` (the Umbrel app) and `windows` (Docker Desktop on Windows, the UI as an installed PWA).
