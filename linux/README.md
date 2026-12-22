# clank for Linux

clank runs in Docker on Linux exactly as it does on Umbrel, Windows and a Mac: the same four
containers, the same sandbox. You use it through its own app window, opened from your app menu.
Installing sets up everything, Docker included.

## Install

In a terminal, as yourself (not root):

```sh
curl -fsSL https://raw.githubusercontent.com/caelenm/clank/linux/linux/get.sh | bash
```

1. It downloads clank into `~/.local/share/clank/src`.
2. If Docker isn't installed, it asks, then installs Docker Engine with Docker's own script
   (get.docker.com, which adds Docker's apt/dnf repository) and adds you to the `docker` group.
   It asks for your password (sudo) for that, and for nothing else.
3. It adds **clank** to your app menu, and the command `clank` (in `~/.local/bin`), then starts
   clank. The first time, it downloads clank's containers (a few GB). If three download attempts fail, check registry access and disk space. Set `CLANK_BUILD_FROM_SOURCE=1` to opt into a 20–40 minute local build. Then clank's window opens. Add a model endpoint in
   Settings → Model endpoints.

Run the same command again to update.

Requirements: x86-64 or arm64 Linux with systemd and a desktop, Docker Engine 28 or newer (the
installer's is), about 15 GB free. If Docker was just installed, log out and back in once so the
app menu's launcher can use it (the first start right after installing works without that).
With an NVIDIA GPU and the NVIDIA Container Toolkit, voice input, read-aloud and the agent's
container get the GPU.

For Settings → Folders, a folder chooser: `zenity` (GNOME and most desktops; usually installed) or
`kdialog` (KDE). The window is a Chrome, Chromium, Edge or Brave app window when one is installed,
otherwise your default browser.

## How it's built

Everything is shared with the Mac app. `mac/clank.sh` is the launcher on Linux too,
`mac/clank-host.sh` is the folder helper, and `mac/docker-compose.yml` defines the containers. This
folder only replaces what Linux does differently:

| | Mac | Linux (this folder) |
| --- | --- | --- |
| Docker | Docker Desktop | Docker Engine 28+ (`clank-linux.sh`) |
| Folder helper | launchd socket | systemd user socket `clank-host.socket` (`clank-linux.sh`) |
| Folder picker, which folders may be shared | `osascript` | zenity/kdialog/yad (`clank-host-linux.sh`) |
| `host.docker.internal` | Docker Desktop's | this machine's address on clank's network (`docker-compose.linux.yml`) |
| The app | `Clank.app` | a launcher in the app menu and `~/.local/bin/clank` |
| GPU | none | NVIDIA, when Docker has its runtime (`docker-compose.gpu.yml`) |

`mac/VERSION` is clank's version on Linux too.

## Security

As on a Mac (see [mac/README.md](../mac/README.md#security)): clank listens on `127.0.0.1` only,
every request needs the sign-in cookie that only clank's window has (or a browser you signed in with
the username and password from **Settings → Sign-in**, off until you set them), the agent sees only the
folders you share, and model keys and git tokens stay with the gateway. On Linux:

- **The folder helper** listens on clank's own Docker network (`clank0`, an address like
  `172.30.85.1` that nothing else on this machine routes), not on your LAN. The gateway reaches it
  with a token only it has. The agent's container can't reach it: its network has no route to this
  machine, and the egress proxy refuses private addresses. With **ufw** on, the installer adds one
  rule so the gateway can reach it (`ufw allow in on clank0 ... port <helper port>`).
- **Folders you can share:** folders inside your home folder or on a mounted disk (`/media`,
  `/run/media`, `/mnt`). Never your whole home folder, its hidden folders (`~/.ssh`, `~/.config`
  and so on), a whole disk, system folders or clank's own folder. Links count as where they lead.
- **The window:** with Chrome, Chromium, Edge or Brave, clank's window has its own browser profile
  (`~/.local/share/clank/Window`), so its sign-in cookie isn't in your everyday browser. With only
  another browser, clank opens in your default browser and the cookie lives in its profile.
- **The docker group** is as powerful as root: any program you run can use Docker, and so control
  any container, clank's included. That's true of any Docker setup. clank protects you from the
  network, from websites and from the agent, not from malware already running as you.

## Where things are

| What | Where |
| --- | --- |
| The launcher | `~/.local/share/applications/clank.desktop`, which runs `~/.local/share/clank/src/mac/clank.sh launch` |
| The command | `~/.local/bin/clank` |
| Settings, shared folders, secrets (`.env`, readable only by you), logs | `~/.local/share/clank` |
| The folder helper | `~/.config/systemd/user/clank-host.socket` and `clank-host@.service` |
| Chats, cloned repos, packages, clank's settings | Docker volumes `clank_*` |

## Commands

```sh
clank              # open clank (starts it if needed)
clank status
clank logs gateway
clank stop
clank signout-all  # sign every clank window out
```

## Uninstall

```sh
clank uninstall                # keeps your data
clank uninstall --remove-data  # deletes it too
```

This removes the launcher, the command, the folder helper and the containers. Folders you shared
are never touched. Docker stays installed.

## Testing

`.github/workflows/linux.yml` checks the scripts (shellcheck, `linux/test-host.sh` and the Mac's
`mac/test-host.sh`, since the helper is shared), then installs clank on a fresh Ubuntu runner
with `get.sh` and checks it end to end: sign-in, Host checks, the sandbox's isolation, the folder
helper (with and without its token, and not from the agent's container), a shared folder reaching
the agent read-only, updating in place, and uninstalling. The images come from `windows.yml`,
which pushes them on a push to `linux` too.
