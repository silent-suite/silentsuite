# Updating

Restart your current self-hosted release or move a standard Compose installation to a newer verified release.

## How Versions Are Pinned

`docker-compose.yml` contains no image reference of its own. It requires `SILENTSUITE_SERVER_IMAGE` from `.env`, which the installer writes as the immutable OCI index digest of the release it verified:

```
SILENTSUITE_SERVER_IMAGE=ghcr.io/silent-suite/silentsuite-server@sha256:<index digest>
```

There is deliberately no default, so Compose refuses to start rather than run an unverified image. A mutable `:version` tag is only ever used to *find* a release; `latest` is never the authority for what runs, and moving a tag cannot change your running server.

## Restarting the Version You Have

```bash
./update.sh
```

This re-pulls the image already pinned in `.env`, recreates the containers, and waits for health checks to pass. It does **not** change SilentSuite versions — the digest in `.env` is immutable by design, so `docker compose pull` is a no-op across versions.

## Upgrading to a New Version

The updater supports standard Compose installations from `v0.5.21-beta.2`,
`v0.5.22-beta`, `v0.5.23-beta`, and later compatible releases. It requires
Docker Compose v2, `jq`, and `flock`. The two named volumes and the installer’s
optional proxy override are supported. A custom Compose file, a changed
PostgreSQL image, and a server key stored outside `/data` are refused before
sync is interrupted.

If your installed updater already supports `upgrade`, choose a newer published
release and run this from your installation directory. Replace `vX.Y.Z` with
that release’s tag.

```bash
./update.sh upgrade --version vX.Y.Z
```

For your first upgrade from an older supported release, use its installer to
stage a published target that includes the new updater. The sibling directory
must be new. Run the updater from the staged release.

```bash
bash ./install.sh --version vX.Y.Z --stage-only ../silentsuite-vX.Y.Z
bash ../silentsuite-vX.Y.Z/update.sh upgrade --install-dir "$PWD"
```

If staging stops with a message that the release is a draft or is missing files,
run the same command again. Older installers sometimes misread the release
details, and nothing is changed until every check passes.

Stage-only checks the tag, manifest, checksum and archive. The upgrade verifies
the published releases and registry images again before stopping the server.
Re-running `install.sh` in install mode is not the upgrade path. If your
installer says the bundle “does not pin PostgreSQL to the expected immutable
digest,” the shipped installer uses an older PostgreSQL pin and this procedure
cannot upgrade that installation.

The updater prints the source and target versions, Compose project and private
backup path before it takes sync offline. It preserves your PostgreSQL and server
data volumes, server key, credentials and proxy settings. Allow time for the
backup, migrations and health checks. Keep other maintenance commands, direct
Docker operations and configuration edits paused until the upgrade finishes.
Do not edit the digest in `.env` by hand.

If interrupted, repeat the same upgrade command. It resumes the original server
if the target had not started. If the target may have run a migration, the
updater instead points you to the private backup and recovery instructions.

See [Backup and Restore](./backup-and-restore.md) for recovery.

## Verify

```bash
docker compose ps
./verify.sh
```

All services should report `healthy`.

## Data Safety

Restarting with `./update.sh` preserves your data: Docker named volumes (`pgdata`, `server_data`) are not affected by container recreation. It is still good practice to [back up](./backup-and-restore.md) before maintenance. Losing the server data volume means losing the server secret key, and encrypted data becomes unrecoverable without it.
