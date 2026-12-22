# clank for Windows

clank runs in Docker on Windows exactly as it does on Umbrel: the same four containers, the same
sandbox. You use it through its own app window. Installing sets up everything, Docker Desktop included.

## Install

Open PowerShell (not as Administrator) and run:

```powershell
irm https://raw.githubusercontent.com/caelenm/clank/windows/windows/get.ps1 | iex
```

1. It downloads clank into `%LOCALAPPDATA%\Programs\clank` and adds it to the Start menu.
2. If Docker Desktop is missing, it shows Docker's terms. Type `yes` to accept, and it installs
   Docker Desktop: downloaded from docker.com and checked to be signed by Docker Inc. Windows asks
   for Administrator once. Then restart Windows, or sign out and back in.
3. Open **clank** from the Start menu. The first time, it downloads clank's containers (a few GB). If three download attempts fail, check registry access and disk space. Set `CLANK_BUILD_FROM_SOURCE=1` to opt into a 20–40 minute local build. Then clank's window
   opens. Add a model endpoint in Settings → Model endpoints.

Run the same command again to update.

There's also an installer, `clank-setup-<version>.exe`, on the
[releases](https://github.com/caelenm/clank/releases) page. Windows 11's Smart App Control blocks it,
because it isn't code signed; the command above works either way.

Requirements: Windows 10 22H2 or Windows 11, x64, virtualization turned on in the BIOS (WSL 2),
about 15 GB free. Docker Desktop is free for personal use, education, and small businesses
(under 250 employees and $10M revenue). Larger businesses need a Docker subscription.

## Security

Like a desktop app:

- **Nothing on the network can reach it.** clank listens on `127.0.0.1` only. The agent's
  container has no network of its own; its one way out is the egress proxy, which never reaches a
  private address (your LAN, Windows itself) unless you add one as a model endpoint.
- **Other programs can't drive it.** Every request needs a sign-in cookie, and only clank's
  window has it. Opening clank from the Start menu signs that window in with a one-time token
  that expires after a minute. The cookie is kept in clank's own browser profile
  (`%LOCALAPPDATA%\Clank\Window`), not in your everyday browser. Pages on other sites can't use it
  either (SameSite=Strict, Origin and Host checks). `clank.ps1 signout-all` signs every window out.
  **Settings → Sign-in** can add a username and password, for signing in from another browser on
  this PC. It's off until you set it, and `signout-all` keeps it.
- **Everything is controlled from clank's window.** The launcher only starts and stops the
  containers. It has no way to send the agent a prompt or change a setting.
- **The agent sees only the folders you share.** Settings → Folders → *Add folder* opens Windows'
  own folder picker. The path is what you pick there, never something the agent or the web page
  chose. Each folder appears to the agent as `/workspace/folders/<name>`, read-only or read-write
  as you choose. Drive roots, your whole user folder, Windows, Program Files and AppData can't be
  shared. Everything else the agent works with (cloned repos, packages, chats) lives in Docker volumes.

One limit applies, as with any desktop app: a program already running as you, with access to
Docker, can control any container, clank's included. clank protects you from the network, from
websites and from the agent. It can't protect you from malware that's already on the PC.

## Where things are

| What | Where |
| --- | --- |
| The app | `%LOCALAPPDATA%\Programs\clank` |
| Settings, shared folders, secrets (`.env`, readable only by you), logs | `%LOCALAPPDATA%\Clank` |
| Chats, cloned repos, packages, clank's settings | Docker volumes `clank_*` |

## Commands

```powershell
& "$env:LOCALAPPDATA\Programs\clank\clank.ps1" status
& "$env:LOCALAPPDATA\Programs\clank\clank.ps1" logs gateway
& "$env:LOCALAPPDATA\Programs\clank\clank.ps1" stop
& "$env:LOCALAPPDATA\Programs\clank\clank.ps1" signout-all
```

## Update and uninstall

- **Update:** run the newer `clank-setup-<version>.exe`. The next time clank opens, it downloads the
  new containers. Your data stays.
- **Uninstall:** Settings → Apps → clank. The uninstaller asks whether to delete clank's data as well.
  Folders you shared are never touched. Docker Desktop stays installed; remove it separately if
  you don't need it.

## Building

- Images: `.github/workflows/windows.yml` builds `apps/clank`'s four Dockerfile targets and pushes them
  to `ghcr.io/caelenm/clank-*:<version>` (the packages must be public).
- Signing: releases are signed with Azure Artifact Signing; see [SIGNING.md](SIGNING.md).
- Installer: [Inno Setup 6](https://jrsoftware.org/isinfo.php),
  `iscc /DAppVersion=<version> windows\installer\clank.iss`.
- `windows/VERSION` must match `apps/clank/umbrel/umbrel-app.yml`.
- To try images you built yourself, set `CLANK_REGISTRY` in `%LOCALAPPDATA%\Clank\.env` and tag them
  `<registry>/clank-<target>:<version>`.
