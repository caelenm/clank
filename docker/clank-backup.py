#!/usr/bin/env python3
"""Clank offline backups. Use trusted archives only. No network or running services."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess

VOLUMES = "config gateway workspace memory policy home packages speech mcp-secrets mcp-home egress egress-log".split()
REQUIRED = {"config", "gateway", "workspace"}


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).strip()


def digest(path):
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(block)
    return sha.hexdigest()


def verify(folder):
    index = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
    files = index["files"]
    if index["format"] != 1 or not REQUIRED <= set(files) <= set(VOLUMES):
        raise ValueError("Unsupported or incomplete Clank backup")
    for name, checksum in files.items():
        path = folder / (name + ".tar")
        if path.is_symlink() or not path.is_file() or digest(path) != checksum:
            raise ValueError("Damaged backup for " + name)
    return files


def copy_data(folder, image, root=None, restore=False):
    files = verify(folder) if restore else {}
    if not root and docker("ps", "-q", "--filter", "label=com.docker.compose.project=clank"):
        raise ValueError("Stop Clank before transferring volumes")
    if root and ("," in str(root) or folder.is_relative_to(root) or root.is_relative_to(folder)):
        raise ValueError("Use separate backup and data paths without commas")
    existing = ({p.name for p in root.iterdir()} if root and root.exists() else set()) if root else {
        v[6:] for v in docker("volume", "ls", "--format", "{{.Name}}").splitlines() if v.startswith("clank_")
    }
    if restore:
        if existing.intersection(VOLUMES):
            raise ValueError("Restore requires an empty destination. Existing data was left untouched.")
        names = list(files)
    else:
        if not REQUIRED <= existing:
            raise ValueError("Required Clank volumes are missing")
        names = [n for n in VOLUMES if n in existing]
    docker("image", "inspect", "--format", "{{.Id}}", image)
    if not restore:
        folder.mkdir(mode=0o700)
    for name in names:
        path = folder / (name + ".tar")
        if root:
            dest = root / name
            if restore:
                dest.mkdir(parents=True, mode=0o700)
            if dest.is_symlink() or not dest.is_dir():
                raise ValueError("Expected a data directory for " + name)
            mount = "type=bind,source=" + str(dest)
        else:
            if restore:
                docker("volume", "create", "--label", "com.docker.compose.project=clank",
                       "--label", "com.docker.compose.volume=" + name, "clank_" + name)
            mount = "type=volume,volume-nocopy,source=clank_" + name
        args = ["docker", "run", "--rm", "--pull=never", "--network=none", "--read-only",
                "--security-opt=no-new-privileges", "--user=0:0", "--mount",
                mount + ",target=/data" + ("" if restore else ",readonly"),
                "--entrypoint", "/usr/bin/tar", "-i", image, "--numeric-owner", "-C", "/data"]
        print(("Restoring " if restore else "Saving ") + name, flush=True)
        if restore:
            with path.open("rb") as stream:
                subprocess.run(args + ["-xpf", "-"], stdin=stream, check=True)
        else:
            with path.open("xb") as stream:
                subprocess.run(args + ["-cpf", "-", "."], stdout=stream, check=True)
            files[name] = digest(path)
    if not restore:
        (folder / "manifest.json").write_text(json.dumps({"format": 1, "files": files}, indent=2), encoding="utf-8")
        verify(folder)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["save", "verify", "restore"])
    parser.add_argument("folder", type=Path)
    parser.add_argument("--data", type=Path, help="Stopped Umbrel app data directory instead of Docker volumes")
    parser.add_argument("--image", default="ghcr.io/caelenm/clank-egress:" + Path(__file__).with_name("VERSION").read_text().strip())
    opts = parser.parse_args()
    folder = opts.folder.resolve()
    if opts.action == "verify":
        verify(folder)
    else:
        copy_data(folder, opts.image, opts.data.resolve() if opts.data else None, opts.action == "restore")
    print("Clank backup operation completed")
