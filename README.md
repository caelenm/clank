# clank

[![agent: opencode](https://img.shields.io/badge/agent-opencode-211e1e)](https://github.com/anomalyco/opencode)
[![frontend: SolidJS](https://img.shields.io/badge/frontend-SolidJS-2c4f7c?logo=solid&logoColor=white)](apps/clank/web)
[![gateway: Node.js](https://img.shields.io/badge/gateway-Node.js-5fa04e?logo=nodedotjs&logoColor=white)](apps/clank/gateway)
[![runtime: Docker](https://img.shields.io/badge/runtime-Docker-2496ed?logo=docker&logoColor=white)](apps/clank/Dockerfile)
[![models: Ollama / OpenAI-compatible](https://img.shields.io/badge/models-Ollama%20%2F%20OpenAI--compatible-555)](#why-clank)
[![platform: Docker · Windows · macOS · Linux](https://img.shields.io/badge/platform-Docker%20%C2%B7%20Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-lightgrey)](#install)

**Everything you love about your favorite AI tools, without the lock-in.**

clank is a full AI workspace you run yourself: an agent that writes and ships code, answers
questions, searches your own knowledge and makes real documents. It runs on hardware you own, with
whichever models you choose, and nothing leaves home unless you say so. It runs on
any machine built around Docker, such as a home server or NAS, as well as Windows, macOS and
Linux.

![clank fixing a bug: it runs the tests, finds the cause, edits the code and shows the diff](docs/screenshots/session.png)

## What it does

- **Ships code.** Give it a repo and a task. It reads the code, runs the tests, makes the fix and
  pushes a branch. Every session gets its own git worktree, so you can run several at once on the
  same repo.
- **Knows what you know.** Connect your own knowledge base: folders of notes and documents, offline
  Wikipedia, your own private search engine, and services like Notion, Linear and GitHub. It
  remembers what matters about you and your projects, and you can see and delete every memory.
- **Makes real documents.** Cowork creates and edits documents, slide decks and spreadsheets in free,
  open formats (OpenDocument `.odt`, `.odp` and `.ods`, plus PDF and LaTeX). It renders each page
  and checks it before handing the file over. No subscription is needed to open what it makes.
- **Answers questions.** Chat mode is for everything else, with web search when you want it.
- **Listens and talks.** Optional built-in speech recognition and synthesis run locally.
- **Goes where you go.** Install it on your phone as an app and pick up any session where you left it.

## Model setup and input costs

Start with a connection preset in **Settings → Model endpoints** or enter an OpenAI-compatible URL.
Each endpoint has a [context limit](docs/efficiency.md): a conversation that reaches it is summarized,
by the chat's own model or one you pick, or trimmed without a model call. Clank asks before a
summarizer on someone else's service gets your conversations, and pauses after 100 steps on one
message so a stuck agent can't use up your allowance.

## Why clank

- **Your models.** Use Ollama on your own GPU, any hosted OpenAI-compatible API, or both side by side.
  Switch per conversation. clank shows what each response costs.
- **Your data.** Code, documents, chats, memories and credentials stay on your machine.
- **Your rules.** The agent works in a locked-down sandbox: no root, no access to the rest of your
  system, and no internet unless you allow it. A kill switch takes it fully offline. It asks before
  pushing, and you decide what else needs your OK.
- **Open all the way down.** It's built on [opencode](https://github.com/anomalyco/opencode), with
  open formats and open-source tools, so you can always see how it works.

## How it works

clank is a set of Docker containers. **server** runs opencode and every command the agent runs, as
an unprivileged user. **gateway** serves the web UI and holds your settings, keys and sign-in
tokens; it's the only thing that can talk to the agent's API. **egress** is the agent's only way to
the network. **mcp** runs tools that need secrets, out of the agent's reach. **speech** does local
voice. The agent can use every tool you connect, but it can never read the keys behind them.

## Who it's for

Anyone who wants a capable AI assistant without renting their workflow from someone else:
developers, self-hosters, researchers and writers. If you'd like Claude-style coding and coworking
but on your own terms, with your own models, files and privacy, clank is for you. It's a personal,
educational project, not a supported product.

**[See it in action →](docs/features.md)** · [Setup and details](apps/clank/README.md)

## Install

- **Windows** (PowerShell): `irm https://raw.githubusercontent.com/caelenm/clank/windows/windows/get.ps1 | iex`
- **macOS** (Terminal): `curl -fsSL https://raw.githubusercontent.com/caelenm/clank/mac/mac/get.sh | bash`
- **Linux**: `curl -fsSL https://raw.githubusercontent.com/caelenm/clank/linux/linux/get.sh | bash`
- **Any Docker host** (home server, NAS, VPS), with Docker already installed:
  `git clone --depth 1 https://github.com/caelenm/clank.git && cd clank/docker && ./clank.sh`

The desktop installers set up Docker if needed and add clank to your apps. On a Docker host,
`clank.sh` starts clank and prints a link to open it from any browser on your network. See
[windows/](windows/README.md), [mac/](mac/README.md), [linux/](linux/README.md) and
[docker/](docker/README.md).

### Optional components

Starting with the 0.4.34 development build, new desktop and Docker installations start with a smaller server. Upgrades keep existing components. Use **Settings → Packs** to schedule LaTeX or **Settings → Voice** to schedule local speech. Then close and reopen the app, or run `./clank.sh` again on a Docker host, and choose a speech model. If you start Clank with your own Compose setup or a stack manager, use the manual settings below instead: the scheduled request is read only by Clank's launchers. Office, Chromium, Java and Android remain separate packs.

For manual configuration, set `CLANK_SERVER_IMAGE=server` for LaTeX or `COMPOSE_PROFILES=voice` for speech in Clank's `.env`.
Keep this file private because it also contains credentials.

| Platform | Settings file |
| --- | --- |
| Windows | `%LOCALAPPDATA%\Clank\.env` |
| macOS | `~/Library/Application Support/Clank/.env` |
| Linux | `~/.local/share/clank/.env` or `$XDG_DATA_HOME/clank/.env` |
| Docker | `docker/.env` beside the launcher |

Umbrel includes both components. See [backup and recovery](docs/recovery.md) before upgrading.

Desktop and Docker host installs try the prebuilt images three times. For a deliberate source
build, set `CLANK_BUILD_FROM_SOURCE=1` in the launcher environment. Umbrel builds its own images.

## Update and uninstall

**Update:** run the install command again. On a Docker host, run `./clank.sh update` in
`clank/docker`. Your data stays.

**Uninstall:**
- **Windows**: Settings → Apps → clank. It asks whether to delete your data too.
- **macOS**: `~/Library/Application\ Support/Clank/src/mac/clank.sh uninstall` (add `--remove-data` to delete your data too)
- **Linux**: `clank uninstall` (add `--remove-data` to delete your data too)
- **Docker host**: `./clank.sh uninstall` in `clank/docker` (add `--remove-data` to delete your data too)

Folders you shared are never touched, and Docker stays installed.

If an upgrade fails, set `CLANK_ROLLBACK=1` for one launch to select the previous recorded
healthy image version when still cached. Remove it to retry the current release. This changes
the running images only. Keep backups of data before upgrading.

## Contributing

See [developer setup and release checks](CONTRIBUTING.md) and [the roadmap](docs/roadmap.md).

Edit `main`. The `umbrel`, `windows`, `mac` and `linux` branches are downstreams: when CI passes
on `main`, [downstream.yml](.github/workflows/downstream.yml) merges it into each of them. Files
under `caelen-clank/` and the platform compose and `VERSION` files (`mac/`, `windows/`, `docker/`)
are generated by `apps/clank/dev/sync-store.sh`; don't edit them by hand.
