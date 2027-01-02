# clank

A personal, educational build of [opencode](https://github.com/anomalyco/opencode) that runs
on your own machine. opencode's agent, tools and permission engine are unchanged; clank adds a browser UI
laid out like a web agent's Code tab, a sandbox around everything the agent runs, git over HTTPS,
and a quiet line above the prompt with what the last response cost.

Built from **opencode v2.6.7** (`UPSTREAM`), plus the changes in `patches/`.

| New session | Session | Phone |
|---|---|---|
| ![New session](docs/new-session.png) | ![Session with tool rows and a diff](../../docs/screenshots/session.png) | ![Phone layout](../../docs/screenshots/phone.png) |

(Screenshots from the test stack, with a scripted demo model. More in the [repository README](../../README.md).)

## Install

For Windows, macOS, Linux and any Docker host, see the [repository README](../../README.md#install).
On Umbrel, add the store as described in the [store README](../../README.md), then install **clank** from
**Caelen's Apps**. Umbrel builds the three images on the box: the first install takes several
minutes and about 6 GB of disk (a little under 7 GB with the full LaTeX set). Open clank and:

1. **Settings → Model endpoints.** Base URL of any OpenAI-compatible server, e.g.
   `http://192.168.1.10:11434/v1` (Ollama) or a hosted `https://…/v1`, and an API key if it needs
   one. **Add endpoint** for more (Ollama and OpenRouter side by side); each keeps its own models,
   key and headers. **Fetch from /models**, pick a default code model across all of them, a default
   chat model if Chat should start on another one (and optionally a small model for titles), **Test tool calling** (opencode needs it), **Save**. Fetching also reads, from the endpoint's
   metadata and never a model call, whether each model takes images and what it costs, when the
   endpoint publishes prices; a cost the endpoint reports per request always wins. Each model can be
   limited to Build, Plan or Auto, for small models that should answer questions only.
2. **Settings → Git.** Add GitHub and/or your own Gitea with a personal access token
   (fine-grained, limited to the repos you need) and the name and email to commit as.
   **Test connection** shows the account.
3. **New**, then **Choose environment** to clone a repo (or paste a URL, or start an empty one),
   and describe the task.

Open clank at `http://<server>:8517` on the LAN. On Umbrel its login is in front; everywhere else clank
signs you in itself. Use Tailscale for remote access.

**As an app.** clank is a PWA: **Android** and **desktop** offer *Install* in the browser's menu
(or the icon in the address bar), and **iOS** has Share → *Add to Home Screen*. It then opens in
its own window with the clank icon, and a shortcut for New chat and Files. Android takes the
maskable icon, iOS the 180px one, both drawn by `dev/make-icons.py` and committed in
`web/public`. Browsers only install from a secure address, so use
`localhost`, or an https address such as a tailnet name with a real certificate. Over plain
`http://<server>:8517` the app still works but there is no *Install* and no offline page. When your
sign-in expires, the installed window shows the login.

## What's where

```
browser ─▶ login (Umbrel's, or clank's) ─▶ gateway:8080 ─▶ server:4096 (opencode)
                                          │                  │ agent's shell, git, builds
                                          │ Settings          ▼
                                          └─ writes rules ─▶ egress:3128 (Squid) ─▶ endpoint, git hosts,
                                                                                   the web when allowed
```

| Container | Image target | Networks | Job |
|---|---|---|---|
| `server` | `server` | `sandbox` only | `opencode serve`; runs every command the agent runs |
| `egress` | `egress` | `sandbox` + Umbrel's | Squid, the server's only way out |
| `gateway` | `gateway` | `sandbox` + `voice` + Umbrel's | serves the UI, adds the server password to `/api`, runs Settings and Auto mode, downloads speech models |
| `speech` | `speech` | `voice` only | local speech-to-text and text-to-speech (sherpa-onnx, CPU); only the gateway can reach it, and it can reach nothing |
| `mcp` | `server` | `sandbox` only | local MCP servers that need secrets (`server/clank-mcp-host.mjs`, stdio to HTTP); the only container that mounts their secrets, and it mounts nothing the agent can write |

| Folder (`${APP_DATA_DIR}/data/…`) | Mounted in | Holds |
|---|---|---|
| `workspace` | server (rw), gateway (ro) | repos, at `/workspace/<owner>/<repo>` |
| `config` | server, gateway | `opencode/opencode.json`, sessions (`data/`), `gitconfig`. No secrets: `secrets/` is emptied at start (0.4.27 moved MCP secrets out) |
| `home` | server | `/home/oc`: shell history, caches |
| `packages` | server | `/opt/packages`: `pip install`, `uv tool install`, `npm i -g`, `cargo install`, `go install`, `micromamba install -c conda-forge …` survive updates |
| `gateway` | gateway | clank's own settings, memories, trusted repos, and the secrets the agent must not read: model endpoint keys, git tokens, speech keys, remote MCP servers' headers and sign-in tokens (`oauth/`) |
| `mcp-secrets` | gateway (rw), mcp (ro) | local MCP servers' secrets and the list of servers the mcp container runs |
| `mcp-home` | mcp | `/home/oc` of the mcp container: its npm and uv caches |
| `egress` | gateway (rw), egress (ro) | Squid's rules, and the SOCKS5 proxy's address and password while it is on. The server never sees this folder |
| `speech` | gateway (rw), speech (ro) | downloaded speech models (not backed up) |
| `memory` | gateway (rw), server (ro, `/etc/clank-memory`) | memories as the model sees them |
| `policy` | gateway (rw), server (ro, `/etc/clank-policy`) | rules the agent follows but can't change: the trusted repos |
| `egress-log` | egress (rw), gateway (ro) | the last few hundred refused requests, for Doctor |

### Source layout

| Path | What |
|---|---|
| `Dockerfile` | One file, four targets. Clones `UPSTREAM`, checks the commit, applies `patches/`, adds `web/` as `packages/clank-web`, installs only the CLI and web workspaces with Bun |
| `patches/` | The changes to opencode: `0001` cost source (see Cost), `0002` repo config only when trusted (see Tools), `0003` subagent limit, `0005` image count (see Cowork), `0006` only the gateway may use the API (see The sandbox), `0007` context trimming, `0008` the context limit per endpoint: summarizing or trimming at it, the pause after many steps, fresh tool output sized to it and leaner requests to remote endpoints (see Long conversations), `0017` edits that survive a crash, `0018` skills and instruction files of other tools, `0019` a page the egress proxy refused says so and how to ask for it, `0020` opencode's unfinished features stay off (clank runs its source, where they would all turn on, one of them a way around the agent's permission prompts), `0021` the Context tab counts what a request carried, against clank's own limit, `0022` an automation runs only as you approved it, each run in a session of its own, `0023` a command that hit the process limit says so |
| `web/` | The UI: Solid + Vite on upstream's generated client and Solid data layer (`@opencode/client`, `@opencode/client/solid`) |
| `gateway/` | Node, no dependencies: proxy, static files, Settings routes, git through the server's shell API, Auto mode, sandbox detection |
| `egress/` | Squid config and the entrypoint that reloads it when the rules change; `socks/` is clank-socks (Go, standard library only), Squid's way to a SOCKS5 proxy |
| `server/clank-files.mjs` | What the side panel's editor saves, renames and deletes through, and Storage deletes through, in the agent's container |
| `server/clank-store.mjs` | Measures and clears the tools' caches and installed libraries for Storage |
| `server/clank-procs.mjs` | Counts the container's processes and ends what chats left running |
| `server/clank-preview*.mjs` | The Preview tab's dev servers, and the agent's tool for them |
| `packs/` | Pack manifests (Settings → Packs) and the format |
| `speech/` | The speech service (`server.py`, stdlib HTTP around sherpa-onnx) and its hash-pinned requirements |
| `server/` | Entrypoint, the `opencode` wrapper, start-up self-check, default `opencode.json`, `clank-pack`, clank's MCP server (`clank-mcp.mjs`) and `etc-opencode/` (system config and instructions, read-only to the agent) |
| `umbrel/` | `umbrel-app.yml`, `docker-compose.yml`, icon, `hooks/pre-start` (umbreld runs it on the host before each start: creates the data folders and gives them to uid 1000, since an update doesn't create new ones and Docker would make them root's) |
| `dev/` | `sync-store.sh`, `build-local.sh`, `test-stack.sh`, `update-upstream.sh`, `make-icons.py` |
| `tests/` | Mock LLM, gateway unit tests, sandbox / git / contract / browser tests, the local Umbrel stand-in |

## The sandbox

The container is clank's one isolation backend, on every platform. There is no per-command sandbox
and no second runner: what the agent runs is held by the container, its internal network and the
egress proxy below, and permission rules decide what asks first. Network access and package installs
are opt-in, in Settings → Internet & sandbox: Off (the default), Registries only, or On.

- Every clank container runs as uid 1000 from its first process (gateway and egress too), with
  `cap_drop: [ALL]`, `no-new-privileges`, a read-only root, and nothing added back. No `su`,
  `sudo` or `gosu`; the server image has no setuid or setgid file (the build fails if one is
  left). No Docker socket, no host folder outside the app's data.
- `server`: `pids_limit: 2048`, `mem_limit: 4g`, `cpus: 2`, `/tmp` on tmpfs. On Windows, Mac and
  Linux you change them in Settings → Internet & sandbox → Container (the app's helper checks them
  against the computer, writes `CLANK_MEM_LIMIT`, `CLANK_CPUS` and `CLANK_PIDS_LIMIT` to its `.env`
  and recreates the container). On Umbrel they're fixed by the app's `docker-compose.yml`; Settings
  shows them and a snippet for changing them by hand.
- At `pids_limit` (processes and threads together) no command can start, in any chat. So:
  - `server/clank-procs.mjs` runs all the time and counts. It also finds what chats left running: a process with a
    chat's id in its environment that opencode no longer manages. `gateway/procs.mjs` has it ended when the chat is
    deleted or has been idle for 30 minutes. Commands opencode keeps in the background, terminals, the Preview tab's
    servers, the shared browser and the display are never ended. The Container card shows the count and has **Clear
    leftovers**; the sidebar warns from 85%.
  - a folder's tools (MCP servers and the like) close after 10 idle minutes, not opencode's 60
    (`location_idle_timeout` in `/etc/opencode/opencode.json`).
  - a command during which the limit was hit says so in its output (`patches/0023`, from the kernel's own count in
    `pids.events`) and shows as failed. Without that `git log | grep x` prints nothing and looks like "no match".
- Only the gateway may use opencode's API: the server answers 403 to every other address, its own
  and loopback included (`patches/0006`, `OPENCODE_API_ALLOWED_PEERS`). So a command the agent
  runs can't answer its own permission prompts, even though it can read the server password.
- `sandbox` is `internal: true` with an isolated bridge, so the server has no route anywhere. A
  command that ignores `HTTP(S)_PROXY` gets nowhere.
- **Internet off** (default): no public web. The proxy allows the model endpoints, each git
  remote, SearXNG and Kiwix on their ports, the local services you list, and other apps'
  web services on clank's Docker network by container name (`<app>_<service>_<n>`: HTTP on any port, tunnels to 443 only;
  never their databases, caches, Docker daemons, Bitcoin/Lightning nodes or Tor, by service name
  and by port, and never clank's own). **Registries only**:
  also the package registries. **On**: also any public host on 80/443. The rest of the LAN and
  the machine itself stay closed, and CONNECT to the internet is for 443 only, so SSH and databases
  never go out. Flip it from the globe on the Container chip or in Settings; Squid reloads
  within a second, no restart.
- **SOCKS5 proxy** (optional, off by default): sends the agent's public web traffic (pages, package
  downloads, hosts you allowed) through your proxy, with a username and password if it needs one.
  Squid still decides what is allowed, then hands the request to `clank-socks` in the same container.
  If the proxy is down or refuses, those requests fail; they never go out directly. Model endpoints,
  git hosts, remote MCP servers, SearXNG, Kiwix, local services, other apps and the gateway's
  own downloads don't use it. Site names are looked up by this machine's DNS, not by the proxy: that
  keeps private addresses blocked, but your DNS server still sees the names, and `.onion` names don't
  work.
- **Network kill switch** (true offline mode): only *self-hosted* model endpoints (Ollama) stay
  reachable, whatever Internet says. Git hosts (Gitea, GitHub), Kiwix, SearXNG, other apps, local
  services, remote models and the web are cut, for the agent (the egress rules) and for the
  gateway's own calls (`gateway/killswitch.mjs`: CI, plugin and speech downloads, external speech).
- Each model endpoint is marked **self-hosted** (green) or **remote** (yellow) in Settings → Model
  endpoints; clank guesses from the address (a private address or Docker name is self-hosted) and
  you can change it. The colour follows the model everywhere a model is picked.
- The gateway serves only Umbrel's app proxy, which puts Umbrel's login in front: on umbrelOS
  that is umbreld on the host, so the host's address on Umbrel's network (the gateway
  container's default route), and on releases with an `app_proxy` container (and the test
  stack), `caelen-clank_app_proxy_1`. Every other address is refused: the sandbox and the egress proxy, so the agent
  can't reach Settings or the authenticated API through it, and other apps on Umbrel's network,
  which could otherwise talk to the gateway directly. It finds the proxy, clank's server and
  egress by container name (`caelen-clank_server_1`, `caelen-clank_egress_1`): other apps on
  Umbrel's network have services called `server` and `egress` too.
- Browser requests must come from the address you opened clank by (any name or IP, including
  your MagicDNS name) or a Tailscale address (`100.64.0.0/10`); other sites can't use your Umbrel
  login against it. Not any `*.ts.net` name: anyone can serve a page from their own (Tailscale
  Funnel). The gateway checks this itself and doesn't pass the `Origin` header on, because
  opencode on its own trusts only `localhost`.
- Every write (anything but GET and HEAD) carries an `x-clank: 1` header, which the UI adds. A
  page on another site can't send a custom header without the browser asking first (a CORS
  preflight), and the gateway never says yes, so a form or `text/plain` POST from elsewhere is
  refused even if your browser sends the Umbrel cookie along.
- Each start logs a self-check (`CLANK-SELFCHECK:` lines: uid, socket, setuid count,
  capabilities, route, direct internet). Umbrel shows them under Settings → Troubleshoot → clank.

**Known limits.** opencode runs tools inside its own server process, so a command the agent runs
can read what that process can, including the server password; that password opens nothing,
since the API answers only the gateway. Keys and tokens are elsewhere: model keys, git tokens and
remote MCP servers' secrets and sign-ins in the gateway, local MCP servers' secrets in the `mcp`
container. A tool the agent may use, it may use for anything the tool allows: a token with fewer
rights is still the best guard. The sandbox holds: the agent can't change the egress rules, reach
the gateway's own port, the host, the LAN or the internet beyond what the proxy allows. Anything
that doesn't speak HTTP(S) through a proxy can't use the network at all.

## What's installed

Everything is in the image, so it works with internet off, and nothing runs as root:

| | |
|---|---|
| Base | `ca-certificates`, `curl`, `git` (+ LFS), `ripgrep`, `fd`, `build-essential`, `pkg-config`, `libssl-dev`, `xz-utils`, `unzip`, `zip`, `procps`, `jq`, `tini` |
| Python | `python3` 3.12, `python3-venv`, `python3-dev`, `pip`, `uv`, `ruff` |
| Rust | stable through `rustup` (minimal profile) with `rustfmt` and `clippy` |
| Go | the official release; `GOTOOLCHAIN=local` so it never tries to download a newer one |
| JS / TS | Node LTS (`node`, `npm`, `npx`), `typescript` and `prettier` global, plus Bun |
| HTML / CSS | nothing extra: `prettier` formats, `python3 -m http.server` or the project's dev server serves |
| Pictures | Pillow and matplotlib (`python3-pil`, `python3-matplotlib`), Graphviz (`dot`), `rsvg-convert` (`librsvg2-bin`: SVG to PNG or PDF without a browser), DejaVu fonts |
| LaTeX | `texlive-latex-base`, `texlive-latex-recommended`, `texlive-fonts-recommended`, `latexmk` |
| LaTeX, full | `texlive-latex-extra`, `texlive-science`, `biber` with biblatex (`texlive-bibtex-extra`): set `TEX_EXTRA: "true"` under the server's `build.args` in `docker-compose.yml` (about 0.7 GB more) |
| Anything else | `micromamba install -c conda-forge <pkg>` for system tools and libraries |

Versions are pinned in the `Dockerfile`'s `ARG`s. What the agent installs later (`pip install`,
`uv tool install`, `npm i -g`, `cargo install`, `go install`, micromamba) goes to
`/opt/packages` and survives updates; the preinstalled toolchains themselves are read-only.

**Why no root.** clank's container shares the host's kernel, so root inside it is one kernel or
Docker bug away from root on that machine and every other app on it. opencode on a laptop runs as
your user and asks before `sudo`; hosted agents that do run as root use a throwaway VM per
session, which a home server can't offer. So: a full toolchain at build time, rootless installs
at run time, no `apt` at run time.

## Using it

- **Edit and rewind**: hover one of your messages (always shown on touch screens). The pencil puts
  it back in the message box with everything from it on undone; the rewind button keeps it and its
  reply and undoes everything after. In Code, the agent's file changes since then are undone too
  (opencode's revert). Until you send, a bar says how much is hidden and Restore brings it back
  (as `/redo` does).
- **Incognito** (the ghost at the top right): the next chat or session leaves nothing behind. It
  works in a scratch folder in the server's RAM (`/tmp/incognito/<id>`, not your repos), isn't
  listed in the sidebar or found by search, can't save memories, and gets a fixed title instead of
  one written from your messages. When you leave it, start another or close the tab, the session
  is deleted from opencode with its subagents and the folder goes too; one left open is deleted
  after 30 minutes idle, and at start. Usage keeps only what it cost, per day, as "Untitled".
  Your settings choices made while incognito aren't saved in the browser either.

- **Chat or Code**, the two buttons next to the wordmark. **Chat** is a plain conversation with
  the model: the greeting and a composer, Model and Effort chips, and a sidebar of chats only.
  Its `chat` agent (defined in `server/etc-opencode/opencode.json`) has every tool turned off
  except reading what you attach, writing files under `/workspace/.chats/files` and sharing
  them, so it can still hand you a document. Chats live in `/workspace/.chats`. **Code** is the
  agent below. Opening a session switches to its side, and clank remembers which you used last.
- **Sidebar**: New, Search (titles and messages, opencode's session search), More (Settings,
  Permissions, Usage), Recents grouped by repo with an orange dot on sessions that are running
  or waiting for you. Right-click a session to rename, share as Markdown, or delete.
- **Session**: tool calls are one row each (`Bash npm test`, `Edit server.ts +12 −3`), collapsed,
  with a spinner, tick or cross; open one for input, output (30 lines, then "Show more") and the
  diff. opencode V2 runs most tools from its Code Mode `execute` tool; each call the script made
  becomes its own row. Subagents nest, reasoning folds into "Thinking", errors get a Retry.
  **View diff** shows the session's cumulative diff; **Push** runs `git push -u origin <branch>`.
- **A worktree per session** (Settings → Git, on by default): a Code session in a repo
  gets its own `git worktree` at `/workspace/.worktrees/<owner>/<repo>/<name>` on a new branch
  `oc/<name>`, so two sessions in one repo never edit the same files. It starts from the repo's
  current commit, is trusted while its config matches the repo's, and shows as "worktree <name>"
  in the session's header. Deleting the session removes the worktree and its branch only when
  nothing would be lost (no uncommitted changes, nothing unpushed); otherwise it stays and clank
  says why. When one can't be made, clank asks before the session works in the repo itself. Settings → Storage lists worktrees, and start-up prunes ones whose folders are gone.
- **Files the agent makes.** The agent has a `share_file` tool (and is told to use it): it copies
  the file to `/workspace/shared` and the chat shows a card with Preview, Open and Download. The
  **Files** page in the sidebar lists everything shared, newest first, and, on its second tab,
  every file the agent created or changed (from opencode's record of each step, build clutter
  like `.aux` and `.log` left out), each with a preview. On Umbrel, shared files are also in the Files
  app under Apps › caelen-clank › data › workspace › shared. Files are served as untrusted
  content: HTML, SVG and text get a sandbox policy so they can't act as clank, and nothing
  outside `/workspace` (or reached through a symlink) is served. **Web pages run**: Preview and Open
  show a page with its scripts (WebGL and canvas too), in a sandboxed frame with an origin of its
  own and no network, inside a frame page of clank's that lets it go nowhere else
  (`createPageViewer` in `gateway/files.mjs`). Its `localStorage` lasts as long as the page is open.
  WebRTC is the one thing no browser policy turns off there. When a page is shared, the scripts,
  modules, styles, images and fonts it loads are put into the file (`gateway/htmlbundle.mjs`; from the
  web only what the sandbox may reach), so it also works downloaded; the agent is told what couldn't be.
- **Permission card** above the composer: **Allow once** (1), **Always allow** (2, shows the
  patterns it will save), **Deny** (3, with an optional reason for the agent). These are
  opencode's `once`, `always` and `reject`.
- **Composer**: Enter sends, Shift+Enter is a newline, Esc stops the turn. `+` attaches files
  (images go to the model; other files are uploaded into the repo under `.clank/uploads/` and
  the agent is told where), `/` lists commands (opencode's plus `/compact`, `/undo`, `/redo`,
  `/share`), `@` finds files. The mic appears when speech-to-text is on (see Voice).
- **Chips**: Container (internet on/off), Repo, Branch (local and remote, ahead/behind, new
  branch, stash-or-cancel when the tree is dirty), Model, Effort (only for models with reasoning
  variants), Mode: **Build** (opencode's build agent), **Plan** (its read-only plan agent),
  **Auto** (approves anything not explicitly denied, like `opencode --auto`; the gateway answers
  for it, so it works with no browser open).
- **Settings → Permissions** edits `opencode.json` directly, e.g.
  `"permission": { "bash": { "git push *": "ask" } }` (the default clank ships), and lists and
  forgets rules saved with Always allow.
- Several tabs, or your phone, show the same session live. On a narrow screen the sidebar
  becomes a drawer and the chips scroll sideways.
- **Side panel** (Code; off under Settings → Agents): **Preview** is the app you're building,
  running (see App preview below), **Files** what the agent read and changed with the diff,
  **Terminal** its commands and output. It follows the agent's newest activity until you pick a tab
  or use the page yourself. Drag its edge to resize it.
- **Tasks**: the agent keeps a task list (opencode's `todowrite`, opt-in upstream, turned on with
  `OPENCODE_FLAGS=todo`) above the composer. Tick, add or remove tasks yourself; your edits go to
  the agent with your next message, or with Send now.
- **Files** page: tick several files (shift-click for a range) and download them as one zip.

## App preview

The side panel's **Preview** tab runs the project's dev server in the sandbox and shows it there,
live, in the sandbox's own Chromium. Click, type, scroll, pick a phone or tablet size or dark
colours, answer the page's dialogs, read its console and the server's output, and add either, or a
screenshot, to the chat. Hot reload works, since the browser is next to the server. One **Install and
start** fetches the `chromium` pack, the project's dependencies (with the registries open for just
that), and starts it. Nothing starts by itself.

- **What it can start** comes from `.claude/launch.json`, the file Claude Code's preview uses (`name`,
  `runtimeExecutable` with `runtimeArgs` or `program` with `args`, `port`, `cwd`, `env`, `autoPort`),
  or else is detected: `package.json` scripts (in packages of a monorepo too), Django, Flask, FastAPI,
  Streamlit, Spring Boot (asks for the `java-21` pack), Go, or a plain `index.html`. Or type a
  command. `server/clank-preview.mjs` runs it and finds the port it really listens on, so two
  worktrees of one repo can both run. Up to 6 at once; one stops when its folder is deleted.
- **How it's shown**: the gateway streams pictures of the page from Chromium's DevTools and sends back
  a fixed set of checked actions (`gateway/browser.mjs`). No port is published and no page of the
  app's runs in your browser, so it works the same on a phone, on another computer and over Tailscale.
  DevTools is open to the gateway only (`server/clank-browser-relay.mjs`).
- **The agent** sees and uses the same page once you press **Let the agent use the preview** (the
  **App preview** tool in Settings → Tools, off by default, `server/clank-preview-mcp.mjs`): start,
  snapshot, click, fill, screenshot, console and logs. It starts only what the project defines.
- **Limits**: what you type in the preview is typed in the agent's container, so use test accounts.
  The page reaches the internet as the agent does. No sound, file pickers, or date and colour
  pickers; Android apps still go through the `mobile` tool.

## Automations

The **Automations** page sends a prompt at a time you set: once, at an interval of a minute or more, on days
of the week, or by a cron expression. opencode's scheduler runs them; clank decides which may
run and what they may cost (`gateway/automations.mjs`, `patches/0022`).

- **Every run is a new session** with the model and mode you picked (Build, Plan or Chat). It knows nothing of
  the last run. Runs are listed on the page, not in Recents, except one that waits for you.
- **Its own copy of the repo**, by default: a worktree on a branch of its own, from the commit you were on. It
  doesn't follow your later commits unless the prompt says to. Without it, runs work in the project folder itself.
- **A spending limit is required on a paid endpoint.** It covers all the runs together, subagents and summaries
  too. The gateway sees every model call: it counts what the endpoint reported, or its published prices,
  or tokens when there are neither. At the limit it refuses the next call and pauses the automation until you
  raise the limit or start the count again. The call that crosses the limit still finishes, and so do calls made at the same
  time, so it can end a little over. A reply that was cut off counts as what was sent. On your own endpoint no limit is
  needed; if such a run reaches a paid endpoint without one, it is stopped.
- **The agent can only propose.** It can create one when you ask, and it waits, paused, until you approve it on the page.
  Editing one makes it wait again. opencode checks the approval before every run, against a list only the
  gateway can write and a fingerprint of the prompt, schedule, folder, agent and model, so changing opencode's
  database doesn't get around it. The agent can pause an approved one, not change, resume or delete it.
- **Permissions wait.** There is no Auto mode. A run that needs a permission waits for you, and later
  runs are skipped until it is done. One that asks you a question waits too; the page shows it as running.
- They run only while clank does. If it was off, a missed time runs once when it is back. The kill switch applies as always.
- Up to 0.5.2 the agent could schedule prompts and commands without asking. Those wait for your approval now. Scripts, shell
  commands and event triggers are refused, and old ones can only be deleted.

What this doesn't cover: the agent can call a model endpoint from its shell without saying which session it is,
as it always could. Such calls show in Usage, but not in an automation's count.

## The editor

**Files → All files** in the side panel is the project's folder tree and an editor for it, made of
published packages: CodeMirror 6 with `@replit/codemirror-vscode-keymap` (VS Code's shortcuts),
`@uiw/codemirror-theme-vscode`, `@replit/codemirror-minimap`, `@codemirror/language-data` (about 150 languages,
each loaded when a file needs it) and `@codemirror/merge`. All of it comes from clank, so it works
with internet off. The first page doesn't load it.

- **Suggestions.** JavaScript and TypeScript get TypeScript's own (`@valtown/codemirror-ts`,
  `@typescript/vfs`), in a worker: it knows the browser's types, the file, and what it imports from the
  project, `tsconfig.json`'s `paths` too. It doesn't read `node_modules`, so an installed package has no
  suggestions, and only syntax errors are marked. HTML, CSS, Python, SQL and a few others have CodeMirror's own.
  Everything else, JSON too, gets the words in the files you have open. There are no language servers and no AI suggestions.
- **Saving** (`gateway/editor.mjs`, `server/clank-files.mjs`). The gateway reads the workspace and never
  writes it. A save goes to `clank-files` in the agent's container, like git does, with the hash of
  the file as you opened it. If the file is another one by now, it is refused and you see both versions. A
  very small gap stays between that check and the write. Nothing outside the session's folder can be opened or
  changed, links included, and neither can `.git`.
- **Secrets.** A `.env` file, or one with a recognised secret, opens masked and without what a save needs,
  so masked text can't replace the real one. **Show and edit** opens it as it is.
- **A trusted repo's opencode settings** changed here ask for your trust again, as after a pull.
- Files over 2 MB are read-only, over 5 MB they are only offered as a download. An incognito
  session's files live in the server's memory, so the editor isn't there for them.
- **Comments.** The blue **+** beside a line (drag for several, or `Ctrl+Alt+C` for the selection), here and
  in the Changed list's diffs, quotes the lines in the message box with your note, secrets masked.
- Unsaved changes stay while you look at another tab or session, and the browser asks before you leave the page.

## Agents, search, CI and the GPU

- **Subagents** (Settings → Agents, off by default): opencode's General and Explore subagents,
  with their own model if you pick one, at most N at once per session (default 4, up to 8).
  `patches/0003` enforces the limit, read from `OPENCODE_SUBAGENT_LIMIT_FILE` on every call.
- **Long conversations** (Settings → Model endpoints, per endpoint; see
  [the guide](../../docs/efficiency.md)): at the endpoint's context limit (64,000 tokens by default,
  or the model's window when that is smaller) the conversation is summarized (default for remote
  endpoints) or trimmed (default for self-hosted ones). `gateway/context.mjs` holds the settings and
  writes them to `OPENCODE_CONTEXT_TRIM_FILE`; the server does the work.
  - *Summarize* is opencode's own compaction, started at the limit (`patches/0008`). The summarizer,
    the chat's own model unless you pick another, gets the whole conversation. What goes on is the
    summary, your messages word for word and the latest ~12,000 tokens of work as real tool calls and
    results (`session/kept-steps.ts` in the patch), not opencode's text record of them. A summarizer that
    fails or can't be used is replaced by the chat's own model, and that by a list written without a
    model, so a summary never stops the work. One on someone else's service gets the conversation
    with secrets masked (`gateway/redact.mjs`) and without the system prompt, and never a chat that
    has replies from another endpoint. The chat keeps its full history.
  - *Trim* (`patches/0007`, after
    [hdoer/opencode-context-trimmer](https://github.com/hdoer/opencode-context-trimmer), MIT) makes
    no model call. It drops the oldest turns, shortens older ones to what you asked and the final
    answer, and cuts long tool output from finished steps, in one big cut. Between trims the start
    of the prompt doesn't change, so Ollama, llama.cpp, LM Studio and remote prompt caches are
    reused. `context_recall` searches what was cut.
  - *Pause*: after 100 steps on one message (yours to change, 0 for never) the next step goes out with
    tools off, and the model says what works, what's left and its next step. Continue goes on. The same
    happens when one call was made five times with the same result among the last ten
    (`StepPause.repeats`): the model then says what it is stuck on. 0 turns that off too.
- **The name clank goes by**: model endpoints get `User-Agent: clank`, never opencode's (`gateway/sandboxproxy.mjs`); a
  `User-Agent` under the endpoint's Extra headers wins. In December 2026 NanoGPT answered a client with "opencode" in
  its name without the text DeepSeek V4.1 Flash writes before a tool call: 0 of 24 replies had any, against 47 of 48
  under other names. The agent then worked through dozens of steps without a word.
- **Keeping you posted** (`patches/0008` `Efficiency.TALK`): Build and Plan are asked for a sentence with every step and
  a summary at the end, on every endpoint. opencode asks only some models for that. Subagents aren't asked.
- **Requests to remote endpoints** (`patches/0008`) leave out what a coding step rarely needs:
  - Earlier steps' reasoning goes back as one short line, or not at all, where the model takes that;
    the newest step keeps its own. What each model takes isn't documented, so the gateway asks it
    on explicit Test or Check replay actions (`gateway/efficiency.mjs`): one real tool call, then
    the same step sent back with its reasoning replaced. A model not asked yet gets its reasoning
    back in full.
  - Fresh tool output is sized to the context limit: a whole-file `read` of a file too big for it
    returns its outline (`server/outline.mjs`: ctags, or a regex fallback) and line count instead of
    its first 2,000 lines; reads page at about 8% of the limit, grep returns 40 matches with long
    lines cut, glob 60 paths, and other output (shell keeps the end) is cut to about 10% with the
    whole of it saved to a file the model can page through.
  - The model is told to take fewer, fuller steps, to note what it learned since old output is
    removed, and to change its approach when a problem survives three attempts.
  - A subagent's report to its parent is capped at about 1,500 tokens (the rest stays in the
    subagent's own session).
  - Code agents don't get clank's offline-library, render, pack-list or doctor tools (Chat keeps
    the library). `clank.md` is a short core with `clank-toolchains` and `claude-code-skills`
    loaded when needed. `tests/test-budget.sh` prints what the fixed part of a request costs.
  - Settings → Usage splits each request's input into fixed text (system prompt and tool schemas),
    the conversation, earlier reasoning and tool results, for the last call and the week, and the
    cost popover shows the last call's split.
- **Context tab** (side panel, or the ring in a chat's top bar): how full the last request was against the
  endpoint's limit, with a mark where clank summarizes or trims; what fills it; and what each request
  added, its size, or its share from the provider's cache. The total is the provider's own count. The parts are
  opencode's estimates (`/api/experimental/session/…/context/usage`), fitted to that total. `patches/0021` makes
  them follow what clank really sends: output it trimmed doesn't count, and the steps kept after a summary count as
  the files and commands they are. That is kept in memory, so after a restart the tab says its shares are off until
  the next message. **Raw** lists every part in order and downloads as JSON, with recognised secrets masked.
- **Search** (Settings → Search): opencode's own web search (needs internet on), or your SearXNG
  through clank's `web_search` tool. A SearXNG container next to clank (`http://searxng-web:8080`, or
  `searxng_web_1:8080`) is found and used on its own until you pick a search provider yourself; a
  URL you type is saved when you leave the field. A SearXNG host is always reachable, so search works with
  internet off; JSON must be enabled in its `settings.yml` (`search.formats: [html, json]`). Chat
  has a Search button under the message box, on by default (off = the `chat_offline` agent: no
  web search or pages, but the offline library's `/kiwix` and `/wiki` still work).
- **CI and pull requests** (Settings → Git, per remote: Gitea 1.21+, or GitHub): after a push (the
  Push button, or the agent's `watch_ci` tool) clank polls the branch's head commit — Gitea's commit
  statuses, GitHub's Actions runs for that sha, several workflows included — and its pull request,
  and posts into the session when CI settles and when the PR gets comments, reviews, or is merged.
  Gitea's and GitHub's text is labelled untrusted. If a push isn't watched, the toast says why. A
  badge in the session's top bar shows the state, and a failure to poll it (a token that can't read
  Actions, a host that's down) rather than staying quiet.
- **Keys and tokens stay out of the sandbox.** Model endpoint keys and git tokens live in the
  gateway's own volume, which the server doesn't mount. opencode's provider blocks point at the
  gateway's sandbox-side port (`http://clank-gateway:8090/llm/<provider>`), and git reaches each
  saved remote through it (`url.insteadOf` in the gitconfig, `/git/<remote>/`). The gateway adds the
  key or token on the way out (`gateway/sandboxproxy.mjs`), accepts only the server container's
  address (not the `mcp` container beside it), and forwards only model calls for endpoints
  (`chat/completions`, `completions`, `embeddings`, `models`; not files, fine-tunes or batches) and
  git's smart HTTP and LFS requests for remotes, not the host's web pages or API. So
  the agent can use them for what they're for (a model call, a push) but can't read them or take
  them anywhere else. Keys from before 0.4.25 are moved out of `/config` on the first start.
  MCP servers' secrets are kept apart too (see Tools (MCP)).
- **Secrets stay out of what you read.** The agent works with whatever credential it was given, so
  the model's context keeps it, but every copy a person can see is scrubbed as it is rendered: the
  transcript (your prompts, replies, tool rows and their output), the Terminal panel, the side
  panel's diffs, a Markdown export, the text of a file preview, session titles, and the gateway's
  own warnings. The rules are a fixed list of shapes — GitHub/GitLab/Slack/OpenAI-style tokens, AWS
  keys, JWTs, private keys, `Authorization:` headers, `user:password@` in a URL, `--password=` and
  `PASSWORD=` in commands and env dumps — and each match becomes `[redacted]`
  (`gateway/redact.mjs`, `web/src/lib/redact.ts`, kept identical by a test). A memory that looks
  like a secret is refused instead, since the model reads memories verbatim. The stored transcript
  is what the model needs, so it is not rewritten; the screenshots in the Browser panel are pixels
  and are not either.
- **GPU**: clank declares `permissions: [GPU]`, like Umbrel's Ollama app, so umbreld adds the
  host's GPU to its containers at every start: `/dev/dri` (Intel/AMD) and, when the host has the
  NVIDIA container runtime and `nvidia-smi` works, an NVIDIA device reservation. Nothing to run on
  the host, and on machines without a GPU nothing is added. (umbreld adds it to every service;
  only the server and speech use it.) Doctor and `env_status` show what the agent got.
- **Voice on the GPU**: on x86-64 the speech image carries sherpa-onnx's CUDA 12 build and
  NVIDIA's CUDA libraries (about 2.5 GB more), and uses the GPU when there is an NVIDIA one,
  falling back to the CPU otherwise. Settings → Voice then recommends Whisper large-v3-turbo
  (speech-to-text, 99 languages, 3.2 GB) and full-precision Kokoro (text-to-speech); the service
  uses the best downloaded model for the hardware (the larger ones on a GPU, int8 on a CPU).
- **A model proves itself before it answers**: the first time a model is loaded it transcribes one
  fixed clip (`speech/selftest.wav`) and has to come back with the right words — and when the GPU's
  answer is wrong the CPU is asked for a second opinion. A model that loads but hears nonsense is
  left out (Settings → Voice says what it heard, the log says why) and the next one is used, so a
  bad download costs a few seconds instead of every dictation.

## Plugins and skills

**Plugins** in the sidebar lists the skills of installed plugins; clicking one puts `/name` in the
message box, and typing `/` lists them too. `/name text` asks the agent to load that skill with
opencode's `skill` tool and follow it. **Settings → Plugins** adds and removes plugins.

**`/diagram-design`** is built in: Cathryn Lavery's
[diagram-design](https://github.com/cathrynlavery/diagram-design) skill (MIT, vendored at a pinned
commit, see `server/etc-opencode/skills/diagram-design/CLANK.md`), 54 diagram types as HTML with
inline SVG. In clank it uses system fonts (no network) and makes PNGs with `rsvg-convert` rather than
a browser; its worked examples and its GitHub issue reporter are left out. For anything else the
image has Graphviz, matplotlib and Pillow.

**Compact** is built in and always on (shipped in the server image, `server/etc-opencode/skills/`): it
tells the agent when to suggest `/compact` and how to write a summary the next turn can resume from
(goals, decisions, files, open tasks). `/compact` in the message box stays
clank's own action.

**`/kiwix` and `/wiki`** are built in too: they look things up in offline Wikipedia with clank's
`clank_kiwix_search` tool — the English Wikipedia book in Kiwix (whole, with pictures, newest
snapshot when there are several), never the other books; the best article, read whole or trimmed
to the sections that fit the model's context, and the top 3 when the first match is weak. Set the
Kiwix address under Settings → Internet & sandbox → Offline library: the container name and its
own port (`http://kiwix_web_1:8080`), not the port your browser uses; that one goes in the second
field, for links in answers. Other sources (another ZIM, such as documentation) can be added later
as entries in `SOURCES` in `server/kiwix.mjs`.

`gateway/skills-catalog.json` (made by `dev/pin-skills.py`) pins each plugin's GitHub repository
at a commit, with every file's size and sha256. Nothing third-party is in this repository: adding
a plugin downloads it from raw.githubusercontent.com at that commit, through the gateway, checks
every file, and installs it to `/config/skills/<plugin>/` only if all match. Skills that need a
connector (MCP tools, an API key, OAuth) are left out and listed on the plugin's card; plugins
with nothing left aren't offered (e.g. FDA/Trials/PubMed, which is a connector).

**Code audit (Trail of Bits)** is read-only software auditing from Trail of Bits' public skills
(`trailofbits/skills`, CC BY-SA 4.0): audit-context-building, sharp-edges, differential-review and
fp-check, combined into one plugin (`MULTI` in `dev/pin-skills.py`). Their agents, and the
`code-audit:auditor` agent and `/code-audit:audit` command clank adds, run with opencode
permissions that allow reading, searching, skills and web lookups and deny everything else (no
edits, writes, shell or subagents; `READ_ONLY_PERMISSIONS` in `gateway/skills.mjs`). The two
pieces that write files (function-analyzer, poc-builder) are left out.

## Cowork

**Cowork** in the sidebar makes documents, presentations and spreadsheets in open formats only:
`.odt`, `.odp` and `.ods` (plus PDF), never `.docx`/`.pptx`/`.xlsx` unless you ask by name. A card
puts the `/document`, `/slides` or `/sheet` skill in the composer. The model writes the file from
text (Markdown or Typst through Pandoc, or odfpy scripts with real formulas), then calls
`clank_render_preview`, which renders it with headless LibreOffice and returns each page as an
image. The model looks at the pages, fixes overflow, overlaps and error cells, renders again, and
only then shares the file. It needs the **Office** pack (LibreOffice from The Document Foundation,
Poppler, Pandoc, Typst, Python with odfpy).

Looking at the pages needs a model that takes images. Whether it does comes from the endpoint's
metadata, never a model call, so checking is free: OpenRouter's `input_modalities`, LiteLLM's
`supports_vision`, Ollama's `/api/show` capabilities, LM Studio's model type, llama.cpp's `/props`,
and failing all of those a guess from the model's name. A vision model is written to opencode's
config with image input, and one that can't read images is written as text-only, so opencode
swaps each page preview for a note and the model checks the page text `render_preview` also
returns; Cowork shows a quiet line under the composer when that is the case. When an endpoint
refuses a request because of an image (the guess was wrong), clank marks that model text-only for
good ("No (learned)" in Settings → Model endpoints) and carries the session on once, without
images, instead of stopping at an error. A request never carries more than 8 images (`OPENCODE_MAX_IMAGES`,
`patches/0005`): render-and-look loops add pages every round, and OpenRouter routes refuse
requests with too many ("No endpoints found that accept 34 input images"); past the cap the
oldest are replaced by a note, cut back to the newest 4 so the prompt cache isn't rebuilt on
every page.

## Images

The **Images** page makes pictures with an endpoint of its own, set in **Settings → Images** (`gateway/images.mjs`).
It isn't one of the chat endpoints: it has its own URL, key and model.

- **What works:** any server with OpenAI's image API (`/images/generations`, and `/images/edits` to start from
  pictures): OpenAI, LiteLLM, LocalAI. OpenRouter and xAI want small differences, which clank handles by their address.
- **Start from pictures:** up to 4, from the page or your own (20 MB together; big ones are made smaller in the browser first).
  Not every model takes them.
- Pictures are made in the background, two requests at a time, and take up to 5 minutes. They are saved as
  files in `/workspace/images`, where the agent can see them too. What they were asked with is kept in the gateway's state.
  Canceling stops clank waiting; the endpoint may charge anyway.
- **Cost:** shown for the month and in Usage when the endpoint reports it. Otherwise only the pictures are counted. There is no
  spending limit here, since nothing is made unless you press Make.
- **The key** stays in the gateway and goes only to the address it was saved with; saving another address without a key
  forgets it. The agent never gets it, and clank passes none of its requests on to the endpoint. If the endpoint answers with a link, clank follows it only to the
  endpoint itself or a public https address, without the key.
- With the network kill switch on, only an endpoint of your own is reached.

## Memories

**Settings → Personalization** holds your name (the greeting uses it) and memories: short,
durable facts about you ("Prefers uv over pip", "Writes Canadian English") that every new
session starts with, in Chat and in Code. You add, edit and delete them there, optionally tag
one with a repo (only sessions there get it), clear them all or export them as Markdown.

If you let it, the agent can save one with its `remember` tool when you tell it something worth
keeping; a "Memory saved" row appears where it happened, with **Undo**. It's told not to save
task progress, secrets, health, finances or other people's details, and the gateway refuses
anything that looks like a token or key, anything over 200 characters or one line, and more
than 200 memories; a near-duplicate updates the old one. The agent can't edit or delete
memories: the store is in the gateway's own folder, and what the model sees is rendered into
`data/memory/memories.md`, mounted read-only in the agent's container and listed in opencode's
instructions. At most 4 KB is given to the model (oldest agent-made ones are left out first,
never deleted, and Settings shows which). Turning **Use memories** off gives the model none
and removes the `remember` tool.

## Packs and Doctor

**Settings → Packs** installs toolchains into `/opt/packages` without rebuilding the image: each
pack is a manifest in [`packs/`](packs/README.md) that `clank-pack` (in the agent's container,
uid 1000) follows. Downloads go through the egress proxy and are checked against pinned
sha256s before anything is unpacked. Each command gets a shim in `/opt/packages/bin`, first on
`PATH`, so it works in the agent's next command with no restart. With internet off, the gateway
opens a pack's download hosts in Squid for the length of its install (the *install window*) and
closes them after. A pack that needs hosts at build time (Gradle, Maven) offers to keep them
open. Things a container can't do for itself (`/dev/kvm`, more memory) are shown as *host
actions* with the compose lines to add; clank never changes them itself. The agent can run
`clank-pack list|install|uninstall|doctor` too, but its installs still need the hosts allowed.

The packs clank ships (all downloads pinned; conda-forge packages at exact versions, checked by
micromamba against conda-forge's own hashes):

| Pack | What | Size | Notes |
|---|---|---|---|
| `java-21` | OpenJDK 21.0.9 from conda-forge | ~560 MB | keeps Maven Central and Gradle reachable if you tick the box |
| `chromium` | Chrome for Testing's headless shell 153 (what Playwright 1.63 drives) and the libraries it needs from conda-forge | ~380 MB | `chromium` on `PATH`; the Playwright tool uses it |
| `android` | command-line tools, platform-tools, build-tools 36.1.0, Android 16 (API 36) platform | ~500 MB | x86_64 only (Google ships no Linux arm64 SDK tools); needs `java-21` |
| `android-emulator` | the emulator, an API 36 Google APIs x86_64 image, `clank-emu start/stop` | ~4 GB | host actions: `/dev/kvm` and `mem_limit: 8g` |

Two sets stay **image build options** in `umbrel/docker-compose.yml` instead, because they need
system packages that can't be installed without root and aren't on conda-forge:
`TEX_EXTRA` (texlive-latex-extra, texlive-science, biblatex and biber: Ubuntu's TeX Live has no
working `tlmgr`, and conda-forge's is incomplete) and `GUI_TEST` (Xvfb, Openbox, xdotool,
AT-SPI, x11vnc, noVNC, scrot). With `GUI_TEST: "true"` the agent can run `clank-display start`
for a virtual screen (`DISPLAY=:1`), and a **Display** button in the session shows it live.
That page comes from the agent's container, so the gateway serves it sandboxed: it runs in an
opaque origin and can't act as clank.

**Internet** has a third setting between Off and On: **Registries only** opens PyPI, npm,
crates.io, the Go module proxy, conda-forge and Maven Central (plus installed packs'
registries) on ports 80/443, so dependencies install and nothing else does.

**Fully offline mode**, on the same page, goes the other way: the public web, package registries
and the rest of the LAN stay closed, and the agent reaches only the model endpoint, your git hosts
and the **local services** you list by container name and port (`kiwix_web_1:8080`,
`gitea_server_1:8085`). Anything you didn't list stays closed, other apps' containers and the
machine itself included, and CONNECT goes only to 443 (and to the ports of what you listed). It wins
over Internet being on, so it is the one switch to flip on a box that should never go out.

In every mode, hosts that you didn't type into Settings (ones the agent asked for and you
allowed, or a pack keeps) reach public addresses only: a name that resolves to a LAN or Docker
address is refused, so allowing `docs.example.dev` can't open your router.

**Chats**, near the bottom of Settings → Internet & sandbox, deletes every chat, every Code session,
or both (`gateway/sessions.mjs`; one at a time is in the sidebar, in a chat's own menu). A reply
being written is stopped, and archived ones and subagents go too. A session's worktree goes when nothing in it
would be lost, otherwise it stays and Storage lists it. The chats' cost leaves Usage with them.
Automations' runs stay (they go with their automation), and so do repos, files, attachments and
memories. `before-upgrade.db`, the copy kept from before the last opencode upgrade (docs/recovery.md),
is not touched, so it still holds the chats from before that.

**Storage**, below it, is what is on clank's disk and can
go, biggest first: the git repos cloned into `/workspace` (flagged when they hold work that isn't
committed or pushed), the files in `shared/`, chat uploads and chat files (the folders stay,
emptied), the tools' caches in `~/.cache` and the home folder (`~/.npm`, `~/.m2`, `~/.gradle`…),
the packages the agent installed into `/opt/packages`, the packs and the downloaded speech
models. Tick several and delete them, or clear everything with the red bin; the confirmation
says how many repos and how much unpushed work go with it. `/config` (settings, sessions,
memories, credentials) is never an object, nor anything else in the workspace or home folder,
and an id is looked up in a fresh listing and checked against its folder before anything is
removed (`tests/storage.test.mjs`: crafted ids, symlinks out of the cache, delete-all leaving
config, `~/.ssh` and non-repo folders alone). The workspace is deleted in by the server
(`clank-files`), and so are the caches and libraries where the gateway doesn't have their volumes, as on Linux,
Windows and Mac (`server/clank-store.mjs`); on Umbrel it mounts the home folder and the package volume. Packs are removed through `clank-pack uninstall`, so their shims
and lock entry go with them.

**Settings → Doctor** checks the model endpoint, the internet setting and what the proxy
refused recently (from Squid's log, newest first), free disk, each installed pack's checks and
host actions, and the speech service. Red and yellow rows have a fix button.

### When the agent needs something

clank's own MCP server (`server/clank-mcp.mjs`) gives the agent, besides `share_file`:
`env_status` (internet setting, reachable hosts, installed packs, free disk), `pack_list`,
`pack_request` and `egress_request`, and `doctor`. clank's instructions tell it to call
`env_status` when a command fails for a missing tool or a 403, and then to ask rather than
improvise. A request can't reach the gateway directly (the sandbox can't), so it's a small file
in `/config/state/requests/`; the gateway checks it (a known pack, a public host name, nothing
else) and shows a card in the session that asked: **Install** / **Allow** or **Deny**. The tool
waits up to 90 seconds for the answer. A host you allow stays reachable (ports 80 and 443) until
you remove it under Settings → Internet & sandbox.

When a Code session opens in a repo, a card lists what the repo seems to need: packs whose
`detect` globs match (a `build.gradle` suggests the Android SDK), and language versions it pins
in `.tool-versions`, `.nvmrc`, `.python-version`, `rust-toolchain.toml` or `go.mod`.
**Install** runs the packs; **Install with mise** runs `mise install` (mise is in the image,
installing into `/opt/packages/mise`) with the release hosts it needs opened for that run;
**Prepare for offline** runs the repo's dependency fetch (`uv sync`, `npm ci`, `cargo fetch`,
`go mod download`, `./gradlew dependencies`…) with the registries opened, so later builds work
with internet off.

## Tools (MCP) and repo config

**Settings → Tools** adds MCP servers for the agent: from a small catalog (Playwright with the
`chromium` pack, Fetch, Android through `mobile-mcp` with the `android` pack; each pinned to a
version) or by hand (a local command, or a remote URL). clank writes them into
`opencode.json` as ordinary `mcp` entries and remembers which ones it manages, so your own
entries are never touched. For each entry you pick which agents get its tools (Build, Plan,
Chat); clank turns that into permission rules. Secrets never go where the agent can read them:

- a **remote** server is reached through the gateway's sandbox port (`/mcp/<id>/` on
  `clank-gateway:8090`), which adds its headers from `/state/secrets` and its sign-in token, and
  only towards that server's own host;
- a **local** server that has secrets runs in the `mcp` container (`server/clank-mcp-host.mjs`
  starts it on the first request and serves it over HTTP), which alone mounts them, and which
  mounts nothing the agent can write (no workspace, packages or config), so the agent can't plant
  code there to run with them;
- a local server without secrets runs in the agent's container, as before.

Two limits, by design. The local servers in the `mcp` container share it: they run as one user,
so a server you add can read the others' secrets there. Add only servers you trust with every key
you give that container (the catalog's are pinned versions); a server's secrets reach the other
servers, never the agent. And the agent's own commands can reach those servers over HTTP
(`clank-mcp:9000`), as opencode does: whatever opencode can read to reach them, the agent can too,
since both run as the same user in one container. What gates a tool call made that way is the
permission prompt for the command that makes it. The `mcp` container can't use the gateway's
sandbox port at all (only the server's address can), so a server there can't spend your model key
or push with your git tokens.

**Sign in (OAuth).** A remote server that asks for an account shows **Sign in**: the gateway
finds its authorization server (the MCP authorization spec: protected-resource metadata, then
the server's metadata), registers clank with it (or takes a client ID you paste, for GitHub),
and opens the provider's page in a popup with PKCE. The provider sends it back to
`/clank/oauth/callback` on the address you opened clank by; the gateway keeps the tokens in
`/state/oauth/<id>.json` (0600), refreshes them before they expire, and adds them on the way out
(`gateway/mcpoauth.mjs`). The kill switch stops sign-ins and refreshes. The catalog has GitHub,
Linear, Notion, Atlassian, Sentry and Cloudflare, each checked for working OAuth discovery. The
page shows each server's status from opencode, and whether you're signed in; so does Doctor. A
plugin skill that uses one of them says **Needs: Connect …** in Settings → Plugins until it's set up.

**A repo's own config needs your trust.** A cloned repo's `opencode.json` or `.opencode/` can
start MCP servers and plugins (its code, with the agent's access) as soon as a session opens,
and can loosen permission rules. clank's opencode reads that config only from folders you
trusted (`patches/0002-project-config-trust.patch`, about 20 lines: it skips project config
outside the folders listed in `/etc/clank-policy/trusted-projects.json`, which only the gateway
writes; the agent's container mounts it read-only). Before a Code session starts in
a repo with such config, a card lists exactly what it would run; **Trust and start** records a
hash of the config, so any later change (a pull, an edit) asks again, and **Start without it**
uses clank's config only. Trusting reloads opencode's locations, which cancels permission
prompts that are waiting in other sessions.

**Import from Claude Code or Codex** (Settings → Tools) takes a pasted or picked `.mcp.json`,
`settings.json` or `config.toml`, shows what each part would become, and saves it once
(`gateway/import.mjs`). Nothing follows the file afterwards. clank doesn't look for the file
itself: its containers can't see your home folder.

- **Servers** become entries like those you add by hand, for Build and Plan. Environment values and
  headers are kept as secrets unless they are plainly settings (a number, `true`, a log level, a
  plain address). A server that needs your computer (a path there, Docker, `localhost`), has a
  secret in its command or address, or uses the old SSE transport is skipped, with the reason.
- **Permission rules** become clank rules, in every repository, only where one means exactly the
  same; the rest are listed as skipped. An allow or ask that would loosen a stricter rule is
  skipped too. Allows go to Build only, denies to every agent
  except a plugin's agents that bring rules of their own (Settings → Plugins).
- **Never imported:** bypass and approval modes, sandbox settings, hooks, sign-in tokens.

**Other tools' files in a repo.** Skills in `.codex/skills` are found like those in
`.claude/skills` and `.agents/skills`, with the same trust card. For instructions, each folder
uses the first it has of `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` and
`.github/copilot-instructions.md`; they are never combined
(`patches/0018-codex-gemini-copilot-aliases.patch`).

**Provider policy.** `server/etc-opencode/opencode.json` denies opencode's own hosted providers,
and signing in with a Claude or ChatGPT subscription: clank doesn't pass itself off as Claude Code
or Codex. The latter also stops an OpenAI key added through opencode's own API; add OpenAI as an
endpoint in Settings → Model endpoints, which isn't affected.

**Editors and other clients** connect to the server that is already there: its HTTP API is
described at `/openapi.json`, through the gateway and with the same sign-in as the browser. There is
no separate protocol server and no plugin SDK of clank's own.

## Voice

**Settings → Voice** turns on speech-to-text (the mic in the composer) with one of:

- **Built-in**: NVIDIA Parakeet TDT 0.6B v3 (int8, CC-BY-4.0, 25 European languages), run on the
  machine's CPU by sherpa-onnx in clank's `speech` container. **Download** fetches it (670 MB) from
  Hugging Face at a pinned commit; every file is checked against the sha256 in
  `gateway/speech-models.json`, and a mismatch deletes it. The download goes through the gateway,
  not the agent's egress, and once it's there speech works with internet off. Nothing is loaded
  until you speak, and the model is unloaded after 10 minutes idle (`CLANK_SPEECH_IDLE_MIN`).
  **Remove** frees the disk.
- **External**: any OpenAI-compatible `/audio/transcriptions` endpoint, e.g. Whisper
  large-v3-turbo on a GPU machine, for other languages.

It also turns on text-to-speech: a speaker icon on each reply (shown on hover, always on touch
screens) reads it aloud; click again to stop. Code blocks are skipped, links read as their text.

- **Built-in**: Kokoro-82M v1.0 (int8, Apache-2.0, 165 MB), in the same `speech` container, with
  its American and British English voices and a speed setting. The reply is synthesized a
  sentence or two at a time, so the first words play while the rest is made, and a reply you've
  heard once replays instantly. Phone lock screens show the playback controls.
- **External**: any OpenAI-compatible `/audio/speech` endpoint (Kokoro-FastAPI, Chatterbox,
  OpenAI) with its own model, voice and key. When set, it replaces the built-in voice.

Browsers only give a page the microphone over HTTPS or on localhost, and
`http://<server>:8517` is neither: the mic explains this instead of recording. Open clank
over HTTPS to use it, for example with [Tailscale Serve](https://tailscale.com/kb/1312/serve)
(`https://<server>.<tailnet>.ts.net`), which the gateway accepts as the address you opened it by.

## Cost

The line above the prompt shows the whole last turn: every model call between your message and
the final answer, tool-loop steps and subagents included. `$0.37` from a cent up, two significant
figures below (`$0.0042`), `$0.00` for a reported zero; while a turn runs the previous figure
stays, dimmed. Hover or tap for tokens, cache, the number of calls, the source and the session
total, and this week's input tokens on remote endpoints. **Settings → Usage** lists cost per
session and per day, and input tokens per day and this week against a weekly allowance you type
in (with the weekday it resets): the gateway counts the `usage` each remote model call reports
as the response streams through its sandbox port (`gateway/usage.mjs`, nothing else of it is
kept), so it covers every session, subagents and summaries included. Past 80% of the allowance
the cost popover says so.

Where the number comes from, per call:

1. **Reported by the endpoint**: `usage.cost` in the response (OpenRouter, LiteLLM, OpenCode Zen).
   opencode V2 already reads this and prefers it over rates.
2. **Published prices**: what the endpoint's own model list says a model costs (OpenRouter's
   `pricing`, LiteLLM's `/model/info`), read on **Fetch from /models** and written as opencode's
   `cost` fields. Nothing is typed in by hand, so a price change is picked up by fetching again.
3. **Neither** (a local model): the line shows tokens, `12.4k in · 1.1k out · last response`.

The patch adds `costSource` (`reported` / `rates` / `none`) to each step's
`session.step.ended` / `session.step.failed` event and to the stored assistant message, through
opencode's schema, projector and client store, with a unit test. That's the whole diff against
upstream.

## Differences from the spec, and why

| Spec | clank | Why |
|---|---|---|
| `@opencode-ai/sdk`, OpenAPI at `/doc` | `@opencode/client` (V2's generated client) and `/openapi.json` | That's what V2 ships |
| Server patch reads `usage.cost` and cost headers | Patch only adds `costSource` | V2 already reads `usage.cost`. A cost header (LiteLLM's `x-litellm-response-cost`) is sent before a streamed response, so it can't hold that response's cost; opencode always streams. With LiteLLM, turn on its option to include cost in streaming usage instead |
| `"git push *": "ask"` | `"bash": { "git push *": "ask" }` | In opencode's config the pattern sits under the tool; at the top level it is read as a tool name and never matches |
| Egress allowlist in `/config/egress` | `data/egress`, mounted in gateway and egress only | `/config` is writable by the agent, which could have turned the internet on itself |
| Gateway: nginx-unprivileged, uid 101 | Node, uid 1000, no dependencies | It needs logic (Settings, git, Auto mode, sandbox checks) and writes files the server reads as uid 1000 |
| Debian slim | Ubuntu 24.04 LTS for server and egress (Node, Bun, micromamba from their own pinned images) | Equivalent userland; it is what the build could be tested with here |
| Compose references `clank:local` tags | `build:` with `target:`, like the store's other apps; `dev/build-local.sh` makes the `:local` tags | Umbrel builds on install and on update |
| Memory and CPUs set from Settings | Set from Settings on Windows, Mac and Linux (through the app's host helper); shown read-only on Umbrel, set in `docker-compose.yml` (4g, 2 CPUs, 2048 processes) | Changing them needs the Docker socket, which clank never gets; the desktop apps' helper runs on the host and does it |
| `$0.0142 · last response` (example) | `$0.01 · last response` | The display-rules table says two decimals from a cent up |
| Development under `clank/` | `apps/clank/` and `caelen-clank/` | This repo's layout |
| Light theme | Not built | The spec has no sampled light palette yet |

## Testing

The mock endpoint (`tests/mock-llm.mjs`) scripts the model from the prompt: `#tool <name> <json>`
lines become tool calls, one per step; `mock-priced` reports `usage.cost`, `mock-free` doesn't.

```bash
apps/clank/dev/build-local.sh
```

```bash
apps/clank/dev/test-stack.sh up
```

```bash
apps/clank/tests/test-sandbox.sh && apps/clank/tests/test-git.sh && apps/clank/tests/test-toolchain.sh
```

```bash
apps/clank/tests/test-packs.sh && apps/clank/tests/test-mcp.sh && apps/clank/tests/test-assist.sh && apps/clank/tests/test-speech.sh
```

```bash
apps/clank/tests/test-trim.sh && apps/clank/tests/test-summarize.sh && apps/clank/tests/test-budget.sh
```

```bash
node apps/clank/tests/e2e-ui.cjs /tmp/shots
```

`test-stack.sh` runs the real `caelen-clank/docker-compose.yml` with a stand-in Umbrel (app
proxy on 127.0.0.1:8517, a fake internet on a documentation subnet, the mock LLM, and a Gitea).
CI (`.github/workflows/clank.yml`) does all of this on every change.

| Milestone | Covered by | Not covered here |
|---|---|---|
| 1 Container and sandbox | `test-sandbox.sh` (46 checks, including Tailscale and cross-site origins and another app's `server` on Umbrel's network) | Real internet, which the test machine doesn't have; a fake public host stands in |
| Another opencode release | `test-engine.sh`: the session database is copied first and can be restored, opencode's experiments stay off, the agent can't turn on the API that skips permissions | A real installation's data, which is compared by hand before a release |
| SOCKS5 proxy | `test-socks.sh` with the real egress image: public http and https through the proxy, SearXNG direct, private addresses and the proxy itself refused, nothing sent out when the proxy is down or refuses; `egress/socks` Go tests; gateway tests; `clank-blocked` in the patches' own tests | A real provider's proxy |
| 2 Umbrel install | `test-stack.sh` on the real compose file | Install, restart and update on an actual Umbrel |
| 3 Web UI | `e2e-ui.cjs`, opened by a non-localhost name: edit → test → fix loop, permission answers, second tab, phone layout | |
| Installable (PWA) | `pwa.test.mjs`: what the service worker caches and what it never touches, the offline page, the cap on cached files; `e2e-ui.cjs`: the manifest and its 192, 512 and maskable icons, the iOS PNG, the worker registering over a secure address, the offline page when the server can't be reached | Install on a real Android and iPhone over HTTPS (it needs a secure address and a certificate browsers accept, which the test stack doesn't have) |
| 4 Git | `test-git.sh` with Gitea, internet off: Test connection, repo list, clone, branch, agent commit and push behind a prompt, Push button, no token in transcripts | GitHub (needs a real token) |
| CI watch | gateway tests with a stubbed API: Gitea's version gate and commit statuses, GitHub's Actions runs for the head sha (several workflows), PR comments, reviews, merge, and what is never news | A real Gitea or GitHub round trip; the watch against the Actions API on GitHub was checked by hand |
| Secrets | `redact.test.mjs` and `web/src/lib/redact.test.ts`: the same fixtures through both copies, ordinary text left alone, the two rule blocks compared; `e2e-ui.cjs`: a password typed into the composer, its command and its output all read `[redacted]` on screen | The stored transcript, which the model needs as it is; pixel-only surfaces (the Browser panel, downloads) |
| 5 Cost | `e2e-ui.cjs` (four reported calls sum to the line) and the patch's unit test | A real provider's dashboard |
| Crash recovery | `test-crash.sh`: opencode killed in the middle of a command and of a multi-file patch; the turn goes on, the patch is finished, no command runs twice, rewind undoes it, a turn from two days ago stays stopped; the patches' own `clank-edit-journal` and `clank-resume` | A power cut on real hardware |
| Long conversations | `test-trim.sh`: a long chat and a 24-step request kept inside a self-hosted window, the prompt's start unchanged between trims, `context_recall`; `test-summarize.sh`: a remote Code task summarized at its limit and finished without repeating a step, by the chat's own model, by another one and after that one fails, the pause and Continue, and a DeepSeek-style mock that refuses a step sent back without reasoning; `test-budget.sh`: the fixed text of a Code request, by part; `context.test.mjs`, `efficiency.test.mjs`, `usage.test.mjs`; the patches' own `bun test` files (`clank-context-policy`, `clank-summarize`, `clank-output-budget`, `clank-efficiency`) | A real model's summaries, and a real provider's cache and bill |
| Chat/Code | `e2e-ui.cjs`: chat session in `.chats` with the chat agent, only Model and Effort chips, a shell call refused, separate sidebar lists | |
| Editor | gateway tests (`tests/editor.test.mjs`, through the real `clank-files`: paths out of the folder, links, `.git`, stale versions, masked files, slow patterns); web tests (line endings, comments, words); `e2e-ui.cjs`: suggestions, saving, both versions after a conflict, secrets, Windows line endings, new files, a phone | A folder shared read-only from the computer; iOS and Android keyboards |
| Automations | `test-automations.sh`: approval, a limit reached mid-run, opencode's database edited by the agent, a waiting permission, a run missed while the server was off; gateway tests (`tests/automations.test.mjs`: prices, cut-off replies, subagents, restarts); the patch's own tests; `e2e-ui.cjs`: the page | A paid provider's real prices |
| Images | gateway tests (`tests/images.test.mjs`: each host's request, where the key goes, links into the network, what isn't a picture, a restart); `e2e-ui.cjs`: settings, making, starting from one, a refusal, a phone, against a scripted endpoint | A real image provider |
| Voice | `test-speech.sh`: the speech container's isolation, read-only models, a transcription of `tests/fixtures/hello.wav`, a WAV from TTS that round-trips through STT; `speech_fallback_test.py`: a model the GPU fails (cuBLAS, at load, in the self-check or mid-request) answers on the CPU and stays there; `e2e-ui.cjs`: the speaker icon and Settings → Voice; gateway tests for downloads and checksum mismatches | The real download inside CI's stack (it runs in CI; here the models were checked from the host) and a phone's lock-screen controls |
| Packs | `test-packs.sh` with fixture packs (install window, shims, lock file, bad checksum, Registries only, doctor, uninstall); `test-official-packs.sh` installs Java, Chromium and the Android SDK for real (CI) | The emulator pack end to end (4 GB and KVM); its emulator binary and libraries were checked |
| Tools and trust | `test-mcp.sh`: a custom MCP server with a secret, per-agent scoping, a repo's MCP server blocked until trusted and again when its config changes, an import, and the provider policy | The Playwright and mobile catalog entries in a session (Playwright's MCP server was checked against the Chromium pack by hand) |
| Agent requests | `test-assist.sh`: env_status, pack and egress requests answered from cards, bad request files dropped, detection, mise, Prepare for offline | mise installing a real language version (needs GitHub and nodejs.org) |
| Memories | gateway tests (validation, secrets, cap, request files); `test-sandbox.sh` (read-only for the agent); `e2e-ui.cjs` (Memory saved row, Undo, the system prompt with and without memories) | |
| Processes | gateway tests (`tests/procs.test.mjs`: what is a leftover and what never is, which chats, an odd or old status file); `tests/test-processes.sh`: one browser from five starts, a leftover ending with its chat, the note at the limit, Storage in a workspace the gateway can't write | A real Chromium's size; days of use |
| Deleting all chats | gateway tests (`tests/sessions.test.mjs`: chats, Code sessions or both, what stays, worktrees kept with their work, a request that doesn't say what); `e2e-ui.cjs` section 15 | A chat history of thousands |
| Storage | gateway tests (`tests/storage.test.mjs`: what is listed and what never is, crafted ids, a symlink out of the cache, packs through `clank-pack`, delete all leaving user data alone); `e2e-ui.cjs`: the section, its objects and the red bin | Deleting inside CI's stack, where the packs the next steps use would go too |
| Display | `test-display.sh` with an image built with `GUI_TEST=true` (skips otherwise) | |

## Moving to a new opencode release

```bash
apps/clank/dev/update-upstream.sh v2.5.0
```

It clones the tag, applies `patches/` (or stops with the conflict to resolve) and rewrites
`UPSTREAM`. Then sync the store package, rebuild, and run the tests; `tests/contract.mjs` checks
every endpoint the UI, upstream's data layer and the gateway call against the new server's
`/openapi.json`.

## Logo

`dev/make-icons.py` draws the glyph: a lowercase "c" as a thick open ring (stroke 22% of the
size, round caps, opening right) with a small square in the opening holding 10 over 01 (cut out, in a 3x5 pixel
font), in clank blue (`#4a8dff` on
dark, `#2f6fe0` on light). The Umbrel tile is the white glyph on a blue square with 22% corners.
The empty-state mascot is a small pixel robot. Neither uses anything of Anthropic's.

The same script writes the PNGs the web app manifest and the iOS home screen need
(`icon-192`, `icon-512`, `icon-maskable-512` on a full-bleed square, and `apple-touch-icon.png`
at 180px), by rendering the SVG with chromium, which the image already has. The PNGs are
committed: the build container has no rasterizer.

## License

opencode is MIT-licensed; its license is kept in `LICENSE.opencode` and in every image. clank's
own code is under the same terms. The licences of the packages in the web page are at
`/third-party-licenses.txt`, written when it is built.
