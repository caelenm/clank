# Backup and recovery

The desktop and Docker launchers compare each downloaded image's local repository digest with the published registry index using Docker Buildx. They remember successful checks by version in the private launcher settings. The first verification needs network access. These are registry integrity checks. They do not independently authenticate the publisher. Explicit local source builds have no registry digest.

After an unsuccessful startup the launcher tries the previous healthy version once if its images remain cached. This restores images only. It cannot reverse data migrations. Keep previous images and make an offline backup first.

## Move or restore data

Use Python 3.9+ and Docker with the egress image already cached. Run from the repository root. On Windows use `py -3` in place of `python3`. On Umbrel stop the app first and pass `--data /absolute/path/to/caelen-clank/data` to select the app's data directory. For an older release or Umbrel, supply `--image` with the local Clank egress image name and tag.

1. Stop Clank completely with its launcher. Keep Docker running.
2. Use private encrypted storage. The backup contains plaintext credentials, session history, local repositories, models and caches. Protect it like the original installation.
3. Save to a new directory and check the copy after transferring it.

```sh
python3 docker/clank-backup.py save "/private/Clank backup"
python3 docker/clank-backup.py verify "/private/Clank backup"
```

4. Restore only a trusted backup into a fresh destination. A checksum detects corruption but cannot establish who created the backup. Restore refuses existing Clank volumes or data directories.

```sh
python3 docker/clank-backup.py restore "/private/Clank backup"
```

5. Start Clank and check sessions, endpoint access, repositories and files. Reconfigure host folders and host-specific addresses. Host launcher files, shared folders, the host model server and external repositories outside Clank volumes are excluded. Retain the old installation until verified.

If the copy stops midway, keep the source and choose another empty destination. The utility never deletes existing data or cleans up partial restores.

## When an update brings a newer opencode

The first start with a newer opencode changes the session database for good. Before that, Clank copies it to `before-upgrade.db` in the server's data directory (`/config/data/opencode`) and keeps the copy until the next such update. If there is no room for the copy, the server stops with a message in its log and changes nothing.

Going back normally needs no copy: opencode 2.4.1 (Clank 0.4.x) opens a database that 2.6.7 (Clank 0.5.0) has changed, sessions from after the update included. If an older version can't read it, stop Clank and put the copy back with the newer version's image, then start the older version:

```sh
docker run --rm --network none -v clank_config:/config --entrypoint clank-db-backup ghcr.io/caelenm/clank-server-core:0.5.0 --restore
```

Sessions from after the update are then missing. They stay beside it in `after-upgrade.db`.

## After a crash or restart

When the server starts again it goes on with every turn that was cut off, as long as the turn began less than a day ago. An older turn is ended instead, and continues when you send a message. A turn is resumed at most 10 times.

If the server died while the agent was editing files, Clank finishes the edit from a record it saved before writing. It only does so for a file that still holds what the edit started from, or a cut-off copy of the result. A file that anything else changed in the meantime is left alone. The agent is told which files were saved, deleted or left alone, and rewinding past that turn also undoes them. Rewind needs the folder to be a Git repository, as always.

Shell commands are never run again by Clank. The agent is told that the command was interrupted and decides what to do.

The record holds the new contents of the files being edited. It is kept in the server's data directory, readable only by the server's user, and is deleted when the step ends. Edits of more than 32 MB in one call are not recorded.

Only one server may use a data directory. Compose stops the old container before it starts a new one, so an update is safe. Do not start a second server on the same volumes.
