# Backup, restore and schema versions

`always-on backup` writes one archive with everything needed to bring an agent back: a consistent copy of the database, memory, your operator files and, when the archive is encrypted, the vault key. `always-on restore` puts it back into a stopped instance, checks everything first, keeps what it replaces, and leaves the agent paused until you have looked.

The database also records its schema version. A build refuses to open a database written by a newer one, and before it migrates an older one it writes a snapshot you can go back to.

## What a backup holds

| In the archive | Notes |
| --- | --- |
| `runtime.db` | A `VACUUM INTO` snapshot: consistent while the service runs and writes, with nothing left in a `-wal` file. Events, timers, routines, sessions, approvals, outbox, run history, the wallet ledger, sealed vault entries, MCP servers and tokens. |
| `memory/`, `transcripts/` | Copied file by file. They are not written in one transaction with the database, so a file the agent writes during the backup may be a moment newer or older than the database. Run `always-on stop` first for an exact point in time. |
| `policy.json`, `secrets.json`, `mcp.json`, `agents/`, `skills/`, `skills-pending/` | Operator files, when present. `secrets.json` is the catalog of names and targets; it holds no values. |
| `vault.key` | Only in an encrypted archive, or with `--include-vault-key`. See [the vault key](#the-vault-key). |
| `checkpoints/` and the workspace | Only with `--include-workspace`. |
| `manifest.json` | Format version, time, app version, schema version, instance id, the size and SHA-256 of every file, whether it is encrypted, what was left out and why, and counts of pending events, approvals, queued messages and timers. |

Never in the archive: the `STOP` file, `backups/`, `browser-profile/` (sign-ins and caches), `sdk-home/`, the database's `-wal` and `-shm` files, symbolic links and special files, the Playwright browsers, `.env`, API keys, `VAULT_KEY`, 1Password tokens and anything else that lives in the environment. Keep `.env` (or your systemd environment file) somewhere safe yourself: a restored agent needs the same `APPROVAL_SECRET`, model keys and connector tokens. Anything else found at the top of `DATA_DIR` is listed in the manifest under `excluded`.

Operator login sessions are stripped from archives and cleared on restore. The destination keeps its local `operator.argon2` verifier. On a new machine, run `always-on auth setup` before exposing the service. Conversation sessions are restored as usual.

## Encryption

Give a passphrase to encrypt the whole archive:

```bash
openssl rand -base64 32 > ~/.aoa-backup-pass && chmod 600 ~/.aoa-backup-pass
always-on backup --passphrase-file ~/.aoa-backup-pass
```

The passphrase comes from `--passphrase-file`, `BACKUP_PASSPHRASE_FILE` or `BACKUP_PASSPHRASE`, never from a command-line value. It must be at least 12 characters. Keep it apart from the backups: without it an encrypted archive cannot be opened.

The key is derived with scrypt (N = 2^17, r = 8, p = 1, a random 16-byte salt). The archive is compressed with gzip and then sealed with AES-256-GCM in 1 MiB frames. Each frame's nonce and associated data carry its number, whether it is the last frame, and a hash of the plaintext header (format, salt and cost). Changing, reordering, dropping or cutting off any part makes decryption fail. A wrong passphrase is reported as such before any data is read.

Without a passphrase the archive is gzip only. Gzip's CRC and the manifest's SHA-256 catch corruption, but anyone who can read the file can read the memory files, transcripts and database.

### The vault key

The vault's entries are sealed with a key from `VAULT_KEY` or `DATA_DIR/vault.key`. The database alone is useless without it, and the key alone opens nothing without the database, so where the key goes matters:

- **Encrypted archive:** `DATA_DIR/vault.key` is included.
- **Unencrypted archive:** it is left out, with a warning. Copy it separately, or pass `--include-vault-key` to put it in anyway (another warning: anyone with the file can then open every vault entry).
- **Key from `VAULT_KEY`:** it is never written to an archive. The manifest records `"vaultKey": "env"` and a restore reminds you to set the same `VAULT_KEY`.

After a restore, the summary says how many active vault entries the available key can open.

## Back up

```bash
always-on backup [--out <file>|-] [--passphrase-file <file>] [--include-workspace] [--include-vault-key] [--keep <n>]
always-on backup verify <file|-> [--passphrase-file <file>]
```

- Without `--out` the archive goes to `DATA_DIR/backups/backup-<time>.aoa` (mode 0600, folder 0700). That folder is inside `DATA_DIR`, so the agent's tools cannot read it, but it is on the same disk: copy archives elsewhere.
- `--out -` writes the archive to stdout and the summary to stderr.
- `--keep <n>` keeps the newest `n` archives in `DATA_DIR/backups` and deletes older ones, for scheduled backups.
- `backup verify` reads the header, decrypts, checks every checksum against the manifest, runs `PRAGMA integrity_check` on the database in a temporary folder under `DATA_DIR/backups`, and prints the manifest summary. It exits non-zero on any problem, including a backup whose schema is newer than this build.

The service can keep running during a backup.

### Natively and under systemd

Run it as the service user with the service's environment, as the [systemd guide](setup/linux-systemd.md) does for `doctor`:

```bash
cd /opt/always-on-agents
sudo sh -c 'set -a; . /etc/always-on-agents/env; BACKUP_PASSPHRASE_FILE=/etc/always-on-agents/backup-pass; exec sudo -E -u aoa "$(command -v bun)" dist/cli.js backup --keep 14'
```

The passphrase file must be readable by `aoa` (`chown aoa /etc/always-on-agents/backup-pass; chmod 600`). A systemd timer for a nightly backup:

```ini
# /etc/systemd/system/always-on-agents-backup.service
[Unit]
Description=always-on-agents backup

[Service]
Type=oneshot
User=aoa
WorkingDirectory=/opt/always-on-agents
EnvironmentFile=/etc/always-on-agents/env
Environment=BACKUP_PASSPHRASE_FILE=/etc/always-on-agents/backup-pass
ExecStart=/usr/local/bin/bun dist/cli.js backup --keep 14

# /etc/systemd/system/always-on-agents-backup.timer
[Timer]
OnCalendar=*-*-* 03:15
Persistent=true

[Install]
WantedBy=timers.target
```

`systemctl enable --now always-on-agents-backup.timer`. Then copy `DATA_DIR/backups/*.aoa` off the machine with your usual tool. Plain cron works the same way, with the same command as the service.

### In Docker

The container's root filesystem is read-only and `DATA_DIR` lives in the `agent-data` volume. Stream the archive to the host instead of writing it inside:

```bash
# from the install directory, with the agent running
./scripts/setup.sh backup --passphrase-file ~/.aoa-backup-pass
# or by hand
umask 077
BACKUP_PASSPHRASE="$(cat ~/.aoa-backup-pass)" \
  docker compose exec -T -e BACKUP_PASSPHRASE agent bun dist/cli.js backup --out - > aoa-$(date -u +%Y%m%dT%H%M%SZ).aoa
```

`setup.sh backup` saves to `backups/` in the install directory (mode 0600), then verifies the file in the container. `-e BACKUP_PASSPHRASE` passes the variable by name, so the value never appears in a process list. Do not put `BACKUP_PASSPHRASE` in `.env`: Compose hands `.env` to the agent.

An archive written inside the container (without `--out -`) lands in the volume at `/var/lib/always-on-agents/data/backups/`. Copy it out with `docker compose cp agent:/var/lib/always-on-agents/data/backups/<file> .`.

A host cron entry for a nightly backup:

```cron
15 3 * * * cd /home/me/always-on-agents && ./scripts/setup.sh backup --passphrase-file /home/me/.aoa-backup-pass >>backups/backup.log 2>&1
```

## Restore

```bash
always-on restore <file|-> [--passphrase-file <file>] [--force] [--no-stop]
```

A restore:

1. Refuses while a worker lease on the target database is live, that is while the service is running (or within `LEASE_TTL_MS`, 30 s, of a crash).
2. Refuses when `DATA_DIR` already holds data, unless `--force`.
3. Extracts everything into `DATA_DIR/.restore-<time>/`, rejecting absolute paths, `..`, links, duplicates and anything outside `data/` and `workspace/`. It checks every file against the manifest, runs `integrity_check` on the database, and refuses a database whose schema is newer than this build. Nothing in `DATA_DIR` has changed yet.
4. Moves the current contents of `DATA_DIR` to `DATA_DIR/backups/pre-restore-<time>/` and the restored files into `DATA_DIR`. `browser-profile/` and `sdk-home/` stay where they are, and so do `checkpoints/` and `vault.key` when the archive has none. Every move is a rename inside `DATA_DIR`, so this works when `DATA_DIR` is a Docker volume or a mount point, and the old data stays out of the agent's reach. A `RESTORE.json` in that folder says what happened; if the restore was cut off half way, move the files back by hand. With a workspace in the archive, the current workspace moves to `pre-restore-<time>/workspace/`.
5. Opens the database, migrating it forward if the backup is older (which writes its own pre-migration snapshot), and makes in-flight state safe:

| Restored state | After restore | Why |
| --- | --- | --- |
| Events `running` | `pending` again, or `dead` once out of attempts (the same rule as crash recovery) | No run survives a restore. |
| Outbox `sending` | `failed`, with `meta.uncertain = true` and an explanation | The message may have been delivered after the backup was taken. It is never re-sent on its own. Check the receiver, then `always-on outbox reconcile <id> missing` the ones that did not arrive. |
| Approvals `pending` past their expiry | `expired` | As the runtime would on its next pass. Unexpired approvals stay pending. |
| Wallet holds still open | Released | The run that placed them is gone. |
| Worker lease | Expired (the fence is kept) | The next `serve` takes it at once. |
| `STOP` | Created, unless `--no-stop` | Nothing runs or sends until you run `always-on resume`. |

It prints a summary: pending events, pending approvals, queued and uncertain outbox messages, active timers, whether the vault opens with the available key, where the previous data went, and what to do next.

### Restore natively

```bash
sudo systemctl stop always-on-agents
cd /opt/always-on-agents
sudo sh -c 'set -a; . /etc/always-on-agents/env; BACKUP_PASSPHRASE_FILE=/etc/always-on-agents/backup-pass; exec sudo -E -u aoa "$(command -v bun)" dist/cli.js restore /path/to/backup.aoa --force'
sudo systemctl start always-on-agents   # starts paused: STOP is set
```

### Restore in Docker

```bash
docker compose stop agent
BACKUP_PASSPHRASE="$(cat ~/.aoa-backup-pass)" \
  docker compose run --rm -T -e BACKUP_PASSPHRASE agent restore - --force < backups/always-on-agents-20261220T031500Z.aoa
docker compose up -d agent
```

`docker compose run` uses the same image, environment and volume as the service. The entrypoint is `bun dist/cli.js`, so `restore` is the command.

### After a restore

1. Read the summary's `warnings`. Set `VAULT_KEY` if the backup says `"vaultKey": "env"`.
2. `always-on doctor` (in Docker: `docker compose exec agent bun dist/cli.js doctor`).
3. `always-on approval list`: approve or deny what is still waiting.
4. `always-on outbox list`: for each row marked `uncertain`, check whether it arrived, then `always-on outbox reconcile <id> missing` or leave it.
5. `always-on routine list` and `always-on metrics`: timers that fell due while the backup sat on a shelf fire as soon as the agent resumes.
6. `always-on resume`.
7. When you are happy, delete `DATA_DIR/backups/pre-restore-<time>/`.

## Schema versions

The database stores its schema version in `schema_meta.version` and in SQLite's `PRAGMA user_version`; `schema_migrations` records each migration with the time and the app version that applied it. `always-on db status` (and `doctor`, under `database`) shows the stored and supported versions, the applied migrations, the pre-migration snapshots and the result of `integrity_check`.

On start, a build:

- refuses a database with a higher version than it knows, before changing anything, with `database schema N is newer than this build supports (M)` and the newest pre-migration snapshot;
- otherwise, if migrations are pending on an existing database, writes `DATA_DIR/backups/pre-migrate-v<old>-to-v<new>-<time>.db` with `VACUUM INTO` (mode 0600; the newest 3 are kept), then applies the migrations in order in one transaction. If the snapshot cannot be written (disk full, permissions) it refuses to migrate; `SCHEMA_MIGRATE_WITHOUT_SNAPSHOT=true` overrides that.

A new database starts at the current version without a snapshot.

### Upgrade and go back

Upgrade: take a backup, then start the new image or binary. If it migrates, the log has a `schema_migrated` line with the snapshot path.

To go back to the previous image after a migration:

1. Stop the service.
2. Either restore the backup you took with the older image (`restore --force` run by the older image), or put the snapshot back: move `runtime.db`, `runtime.db-wal` and `runtime.db-shm` aside and copy `backups/pre-migrate-v<old>-to-v<new>-<time>.db` to `runtime.db` (mode 0600, owned by the service user).
3. Start the older image.

Either way you lose what the agent did since the upgrade. Memory files are not versioned and are left as they are.

### Builds from before versioning

Builds before this one did not check the version: they overwrote it with `7` on every start. Migrations from this version onward also install a trigger that makes that overwrite fail, so those older builds stop at start with `database schema is newer than this build` instead of running against a schema they do not know. A build that predates even `schema_meta` is not covered. The check holds from this version onward; it cannot stop an old build opening a database that never ran this one.
