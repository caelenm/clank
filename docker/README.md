# clank on any Docker host

For a machine that runs Docker and has no desktop: a home server, a NAS, a mini PC or a VPS. It's the
same set of containers and the same sandbox as the Windows, macOS and Linux apps. You open clank in
a browser from any device on your network.

## Install

You need Docker Engine 28 or newer with the Compose plugin, git, and about 15 GB free. Run this on
the server as a user who can run `docker` (in the `docker` group, or with `sudo`):

```sh
git clone --depth 1 https://github.com/caelenm/clank.git
cd clank/docker
./clank.sh
```

The first time, it:

1. Writes `.env` next to the script (readable only by you), with a random server password, the
   port (8517), and the names clank answers to: `localhost`, this server's hostname,
   `hostname.local` and its LAN addresses.
2. Downloads clank's images from GHCR (a few GB). If three attempts fail, check registry access and disk space. Set `CLANK_BUILD_FROM_SOURCE=1` to opt into a 20–40 minute local build.
3. Starts clank and prints a sign-in link for each name. Open one in your browser within a minute.
   It works once, and that browser stays signed in.

To sign in on another device (a laptop, your phone), run `./clank.sh pair` and open the new link
there. `./clank.sh pair --reset` first signs out every browser.

Then add a model in **Settings → Model endpoints**. If Ollama runs on the same server, use
`http://host.docker.internal:11434/v1`.

With an NVIDIA GPU and the NVIDIA Container Toolkit, `clank.sh` adds `docker-compose.gpu.yml` so
the agent's container and local speech get the GPU.

## Sign in with a username and password

Once a link has signed you in, **Settings → Sign-in** can set a username and password. Every other
browser then gets a sign-in form at clank's address. It's off until you set it, and links keep
working.

- Only a salted scrypt hash is stored, in the gateway's volume, which the agent can't read.
- Wrong guesses are slowed down, up to a few minutes between tries. A link still signs you in
  meanwhile.
- A password sign-in lasts 30 days. Changing the password or turning it off signs out every other
  browser.
- **Forgot it?** Run `./clank.sh pair` and open the link. For 10 minutes, that browser can set a new
  password without the old one.
- `./clank.sh pair --reset` signs out every browser but keeps the password. If someone else may know
  it, change it too.

Over plain `http://`, others on the network can read a password as you type it. Use HTTPS or a VPN
(below), and don't reuse a password from somewhere else.

## Commands

| Command | What it does |
|---|---|
| `./clank.sh` | Sets up if needed, downloads or builds clank, starts it and prints a sign-in link |
| `./clank.sh pair [--reset]` | A new one-time sign-in link (`--reset` signs out every browser first) |
| `./clank.sh allow NAME[:PORT]` | Also serves clank at this name, then restarts the gateway |
| `./clank.sh status` / `logs` / `stop` | Containers' state, their logs, stop them |
| `./clank.sh update` | `git pull`, then starts the new version. Your data stays |
| `./clank.sh uninstall [--remove-data]` | Removes the containers. With `--remove-data`, also the `clank_*` volumes and `.env` |

## Reaching it from elsewhere

clank serves only the names in `CLANK_ALLOWED_HOSTS` in `.env`. That stops other sites from
reaching it through your browser (DNS rebinding). If you open it by a name it doesn't know, you get
`forbidden`. Add the name with `allow`:

- **Tailscale or another VPN:** `./clank.sh allow myserver.tailnet-name.ts.net:8517`
- **A reverse proxy with HTTPS** (Caddy, Traefik, nginx, Nginx Proxy Manager) forwarding
  `clank.example.com` to port 8517: `./clank.sh allow clank.example.com`. Use a bare name, with no
  port, when the proxy listens on 443. The proxy has to pass the `Host` header through and allow
  WebSockets.

Plain HTTP is fine on a network you trust. Don't publish port 8517 to the internet: use a VPN, or a
reverse proxy with HTTPS. Browsers also only offer **Install** (clank as a phone or desktop app)
over HTTPS. To keep clank off the LAN entirely, set `CLANK_BIND=127.0.0.1` in `.env` and reach it
through the proxy or VPN on the same machine.

## Settings in `.env`

| Key | Default | |
|---|---|---|
| `CLANK_PORT` | `8517` | The port clank is published on |
| `CLANK_BIND` | `0.0.0.0` | The address it's published on (`127.0.0.1` for this machine only) |
| `CLANK_ALLOWED_HOSTS` | this server's names | `name:port` for each way you open it, comma-separated |
| `CLANK_MEM_LIMIT`, `CLANK_CPUS`, `CLANK_PIDS_LIMIT` | `4g`, `2`, `512` | Limits for the agent's container |
| `TZ` | the server's | The agent's time zone |

Run `./clank.sh` after editing it.

## What's different from the desktop apps

- There's no folder picker: **Settings → Folders** is off, since there's no desktop to choose
  folders on. Clone repos into clank or upload files instead.
- Sign-in is a link you open (or a username and password), not a window the app opens for you.
- `docker-compose.yml` and `VERSION` are generated from `apps/clank/desktop/docker-compose.yml` by
  `apps/clank/dev/sync-store.sh`. Edit the template, not these files.
