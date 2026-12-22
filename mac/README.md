# clank for Mac

clank runs in Docker on a Mac exactly as it does on Umbrel and Windows: the same four containers,
the same sandbox. You use it through its own app window. Installing sets up everything, Docker
Desktop included.

## Install

Open Terminal and run:

```sh
curl -fsSL https://raw.githubusercontent.com/caelenm/clank/mac/mac/get.sh | bash
```

1. It downloads clank into `~/Library/Application Support/Clank/src`.
2. If Docker Desktop is missing, it shows Docker's terms. Type `yes` to accept, and it installs
   Docker Desktop for your Mac's chip. It is downloaded from docker.com and checked to be signed by
   Docker Inc and notarized by Apple. macOS asks for your password once.
3. It adds **Clank** to your Applications (Launchpad, Spotlight, the Dock) and opens it. The first
   time, it downloads clank's containers (a few GB). If three download attempts fail, check registry access and disk space. Set `CLANK_BUILD_FROM_SOURCE=1` to opt into a 20–40 minute local build. A small window shows progress. Then clank's window opens. Add
   a model endpoint in Settings → Model endpoints.

Run the same command again to update.

There's no `.dmg` or `.pkg` to download. macOS blocks unsigned apps downloaded in a browser, and
clank isn't signed with a paid Apple developer account. Files fetched with `curl` aren't blocked,
and Clank.app is made on your Mac by macOS's own AppleScript compiler, so nothing needs signing.

Requirements: a Mac with Apple silicon or Intel, a macOS version Docker Desktop supports, about
15 GB free. Docker Desktop is free for personal use, education, and small businesses (under 250
employees and $10M revenue). Larger businesses need a Docker subscription. Docker on a Mac can't use
the GPU, so voice input and read-aloud run on the CPU.

## Security

Like a desktop app:

- **Nothing on the network can reach it.** clank listens on `127.0.0.1` only. The agent's
  container has no network of its own; its one way out is the egress proxy, which never reaches a
  private address (your LAN, the Mac itself) unless you add one as a model endpoint.
- **Other programs can't drive it.** Every request needs a sign-in cookie, and only clank's
  window has it. Opening Clank signs that window in with a one-time token that expires after a
  minute. With Chrome, Edge or Brave installed, the window is an app window with its own browser
  profile (`~/Library/Application Support/Clank/Window`), so the cookie isn't in your everyday
  browser. Without one, the window is Safari, whose cookies macOS keeps from other apps. Pages on
  other sites can't use the cookie either (SameSite=Strict, Origin and Host checks).
  `clank.sh signout-all` signs every window out. **Settings → Sign-in** can add a username and
  password, for signing in from another browser on this Mac. It's off until you set it, and
  `signout-all` keeps it.
- **Everything is controlled from clank's window.** The launcher only starts and stops the
  containers. It has no way to send the agent a prompt or change a setting.
- **The agent sees only the folders you share.** Settings → Folders → *Add folder* opens macOS's
  own folder picker. The path is what you pick there, never something the agent or the web page
  chose. Each folder appears to the agent as `/workspace/folders/<name>`, read-only or read-write
  as you choose. Only folders in your home folder or on an external disk can be shared (what Docker
  Desktop shares). Your whole home folder, `~/Library`, a whole disk and clank's own folder can't be.
  Everything else the agent works with (cloned repos, packages, chats) lives in Docker volumes.
  The first time you share a folder in Documents, Desktop or Downloads, macOS asks whether
  Docker may access it. Allow it, or the folder appears empty to the agent.
- **The keys stay out of the agent's reach.** Model keys and git tokens are kept by the gateway,
  which adds them to the agent's requests on the way out.

The folder picker is run by a small helper. launchd starts it only when the gateway connects to
`127.0.0.1:<port + 1>`, and it needs a token that only the gateway has. It's a shell script that
uses built-in tools only (`osascript` for the picker), loaded as the LaunchAgent
`io.github.caelenm.clank.host`.

One limit applies, as with any desktop app: a program already running as you, with access to
Docker, can control any container, clank's included. clank protects you from the network, from
websites and from the agent. It can't protect you from malware that's already on the Mac.

## Where things are

| What | Where |
| --- | --- |
| The app | `~/Applications/Clank.app`, which runs `~/Library/Application Support/Clank/src/mac/clank.sh` |
| Settings, shared folders, secrets (`.env`, readable only by you), logs | `~/Library/Application Support/Clank` |
| The folder helper | `~/Library/LaunchAgents/io.github.caelenm.clank.host.plist` |
| Chats, cloned repos, packages, clank's settings | Docker volumes `clank_*` |

## Commands

```sh
clank=~/Library/Application\ Support/Clank/src/mac/clank.sh
"$clank" status
"$clank" logs gateway
"$clank" stop
"$clank" signout-all
```

## Uninstall

```sh
~/Library/Application\ Support/Clank/src/mac/clank.sh uninstall                # keeps your data
~/Library/Application\ Support/Clank/src/mac/clank.sh uninstall --remove-data  # deletes it too
```

This removes Clank.app, the folder helper and the containers. Folders you shared are never
touched. Docker Desktop stays installed; remove it separately if you don't need it.

## Building

- Images: `.github/workflows/windows.yml` builds `apps/clank`'s four Dockerfile targets for amd64
  and arm64 and pushes them to `ghcr.io/caelenm/clank-*:<version>` (the packages must be public).
- `.github/workflows/mac.yml` checks the scripts on macOS: bash 3.2, the folder helper's tests
  (`mac/test-host.sh`), and building Clank.app.
- `mac/VERSION` must match `windows/VERSION` and `apps/clank/umbrel/umbrel-app.yml`.
- To try images you built yourself, set `CLANK_REGISTRY` in the `.env` and tag them
  `<registry>/clank-<target>:<version>`.
