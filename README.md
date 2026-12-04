# clank

**A coding agent you host yourself.** clank is [opencode](https://github.com/anomalyco/opencode) in a
locked-down Docker sandbox, with a browser UI built like a web agent's Code tab. Point it at any
OpenAI-compatible model (Ollama on your own machine, a hosted API, or both), give it a repo, and
describe the task. It runs on [Umbrel](https://umbrel.com), Windows, macOS and Linux.

![A Code session: the agent runs the tests, finds the bug, fixes it and shows the diff](docs/screenshots/session.png)

- **Code sessions.** Each session gets its own git worktree and branch, so two sessions on one repo
  never collide. Tool calls fold into rows, edits show as diffs, and **View diff** / **Push** sit in
  the header.
- **You decide what it may do.** Permission cards stop the agent until you allow once, always allow
  that pattern, or deny. Pushes ask by default; set the rest in Settings → Permissions, or let Auto
  mode approve for you.
- **A real sandbox.** The agent runs as an unprivileged user with no Docker socket, no host folders
  and no route out except an egress proxy you control: off, package registries only, or on.
  Secrets for tools live outside the agent's container, where it can't read them.
- **Tools and connectors.** Add MCP servers, local or remote. Sign in to GitHub, Linear, Notion,
  Atlassian, Sentry or Cloudflare with OAuth. clank keeps the tokens; the agent never sees them.
- **Your models, your costs.** Several endpoints side by side, per-model limits (Build, Plan, Chat),
  and a quiet line above the prompt with what the last response cost.

<sub>Screenshots are from clank's test stack, driven by a scripted demo model.</sub>

## A closer look

### Work alongside the agent

Open the side panel to watch the agent's terminal, browse files, or follow the browser it drives.

![The side panel with the agent's terminal next to the conversation](docs/screenshots/panel.png)

### Asks before it pushes

![A permission card for git commit and push, with Allow once, Always allow and Deny](docs/screenshots/permission.png)

### Chat, without a repo

Chat is for questions that don't need a repo, with web search when you set one up.

![A chat answer comparing merge and rebase in a table](docs/screenshots/chat.png)

### Tools and connectors

Remote MCP servers are reached through clank's gateway, which adds their secrets and sign-in tokens
on the way out. Local servers that need a secret run in a container of their own.

| Signed in to a remote server | Connector catalog |
|---|---|
| ![Tools settings with a signed-in remote MCP server](docs/screenshots/tools.png) | ![The connector catalog: GitHub, Linear, Notion, Atlassian, Sentry](docs/screenshots/connectors.png) |

### Sandbox and limits

The kill switch cuts everything but your self-hosted models. In the Windows, Mac and Linux apps,
the agent's memory, CPU and process limits are set from Settings; on Umbrel, Settings gives you the
snippet to add to the app's compose file.

| Internet & sandbox | Container limits |
|---|---|
| ![Network kill switch, internet modes and local services](docs/screenshots/sandbox.png) | ![Editing the container's memory, CPU and process limits](docs/screenshots/limits.png) |

### Doctor

One page that says what clank can reach and run right now, with a fix next to anything that isn't.

![Doctor: model endpoint, internet, disk, GPU, packs, tool servers and speech](docs/screenshots/doctor.png)

### On your phone

<img src="docs/screenshots/phone.png" alt="A session on a phone" width="300">

clank is a PWA: install it from the browser menu on Android and desktop, or Share → *Add to Home
Screen* on iOS.

## Install

### Windows

In PowerShell:

```powershell
irm https://raw.githubusercontent.com/caelenm/clank/windows/windows/get.ps1 | iex
```

It installs Docker Desktop if needed, adds clank to the Start menu and opens it. See
[windows/README.md](windows/README.md).

### macOS

In Terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/caelenm/clank/mac/mac/get.sh | bash
```

It installs Docker Desktop if needed, adds Clank to your Applications and opens it. See
[mac/README.md](mac/README.md).

### Linux

In a terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/caelenm/clank/linux/linux/get.sh | bash
```

It installs Docker Engine if needed, adds clank to your app menu and opens it. See
[linux/README.md](linux/README.md).

The desktop apps open clank's UI in its own app window.

### Umbrel

Install **clank** from the app store, then set up a model endpoint and git in Settings. Umbrel
builds the images on the box, so the first install takes several minutes and about 6 GB of disk.
See [apps/clank/README.md](apps/clank/README.md) for setup, the sandbox in detail, and the
known limits.

## What's in this repository

- `apps/clank/`: the source. The Dockerfile (server, gateway, egress, speech, mcp), the web UI, the
  gateway, opencode patches and tests. See [apps/clank/README.md](apps/clank/README.md).
- `caelen-clank/`: the Umbrel app package, generated from `apps/clank/`.
- `windows/`, `mac/`, `linux/`: the desktop installers and host helpers.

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
