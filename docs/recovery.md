# Backup and recovery for 0.4.34 development builds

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
