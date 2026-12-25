# Backup, restore and schema versions

`nightporter backup` writes one archive with everything needed to bring an agent back: a consistent copy of the database, memory, your operator files and, when the archive is encrypted, the vault key. `nightporter restore` puts it back into a stopped instance, checks everything first, keeps what it replaces, and leaves the agent paused until you have looked.

The running agent also makes one by itself every day. See [Daily backups](#daily-backups).

The database also records its schema version. A build opens only a database with its own schema version; there are no migrations.

## What a backup holds

| In the archive | Notes |
| --- | --- |
| `runtime.db` | A `VACUUM INTO` snapshot: consistent while the service runs and writes, with nothing left in a `-wal` file. Events, timers, routines, sessions, approvals, outbox, run history, the wallet ledger, sealed vault entries, MCP servers and tokens. |
| `memory/`, `transcripts/` | Copied file by file. They are not written in one transaction with the database, so a file the agent writes during the backup may be a moment newer or older than the database. Run `nightporter stop` first for an exact point in time. |
| `policy.json`, `secrets.json`, `mcp.json`, `plugins.json`, `webhooks.json`, `pricing.json`, `model.json`, `plugins/`, `plugin-data/`, `agents/`, `skills/`, `skills-pending/` | Operator files, when present. `secrets.json` is the catalog of names and targets; it holds no values. |
| `secrets/vault.key` | Only in an encrypted archive, or with `--include-vault-key`. See [the vault key](#the-vault-key). |
| `checkpoints/` and the workspace | Only with `--include-workspace`. |
| `manifest.json` | Format version, time, app version, schema version, instance id, the size, SHA-256 and last change of every file, whether it is encrypted, what was left out and why, and counts of pending events, approvals, queued messages and timers. |

Never in the archive: the `STOP` file, `backups/`, `browser-profile/` (sign-ins and caches), `sdk-home/`, everything in `secrets/` but the vault key ([saved settings secrets, provider keys, sign-ins, the password and the devices that get approval alerts](configuration.md#stored-secrets)), the database's `-wal` and `-shm` files, symbolic links and special files, the Playwright browsers, `.env`, API keys, `VAULT_KEY`, 1Password tokens and anything else that lives in the environment. Keep `.env` (or your systemd environment file) somewhere safe yourself: a restored agent needs the same `APPROVAL_SECRET`, model keys and connector tokens. Anything else found at the top of `DATA_DIR` is listed in the manifest under `excluded`.

Operator login sessions are stripped from archives and cleared on restore. The destination keeps its own password. On a new machine, run `nightporter auth setup` before exposing the service. Conversation sessions are restored as usual.

## Daily backups

`nightporter serve`, in every kind of installation, makes a backup when the newest one is a day old. It runs in its own process, and a new archive is read back and checked in full before older ones are deleted. The newest seven are kept (`BACKUP_KEEP`; `0` turns this off, and then nothing deletes archives but you).

They are in `DATA_DIR/backups`, on the same disk as the agent. To survive a broken disk, also keep a copy elsewhere:

```bash
nightporter config set BACKUP_COPY_DIR=/mnt/backup-disk
```

A backup you make by hand is not copied there; the agent makes and copies one within the hour when the newest copy is a day old. The folder must exist and be outside `DATA_DIR` and the workspace. When the disk is not mounted you get a message, and the empty mount point is not filled. The backup itself is still made and old ones still go; the agent tries the copy again every hour. In Docker, mount the folder into the container first, writable for uid 10001.

Set `BACKUP_PASSPHRASE_FILE` to encrypt them. Without it, anyone who can read the archives can read the agent's memory, and the [vault key](#the-vault-key) is left out, so copy that separately if you use the vault.

If a backup fails, the agent sends you a message (once a day) and tries again every hour. `nightporter doctor` and the System view show how old the last one is.

## Encryption

Give a passphrase to encrypt the whole archive:

```bash
openssl rand -base64 32 > ~/.nightporter-backup-pass && chmod 600 ~/.nightporter-backup-pass
nightporter backup --passphrase-file ~/.nightporter-backup-pass
```

The passphrase comes from `--passphrase-file`, `BACKUP_PASSPHRASE_FILE` or `BACKUP_PASSPHRASE`, never from a command-line value. It must be at least 12 characters. Keep it apart from the backups: without it an encrypted archive cannot be opened.

The key is derived with scrypt (N = 2^17, r = 8, p = 1, a random 16-byte salt). The archive is compressed with gzip and then sealed with AES-256-GCM in 1 MiB frames. Each frame's nonce and associated data carry its number, whether it is the last frame, and a hash of the plaintext header (format, salt and cost). Changing, reordering, dropping or cutting off any part makes decryption fail. A wrong passphrase is reported as such before any data is read.

Without a passphrase the archive is gzip only. Gzip's CRC and the manifest's SHA-256 catch corruption, but anyone who can read the file can read the memory files, transcripts and database.

### The vault key

The vault's entries are sealed with a key from `VAULT_KEY` or `DATA_DIR/secrets/vault.key`. The database alone is useless without it, and the key alone opens nothing without the database, so where the key goes matters:

- **Encrypted archive:** `DATA_DIR/secrets/vault.key` is included.
- **Unencrypted archive:** it is left out, with a warning. Copy it separately, or pass `--include-vault-key` to put it in anyway (another warning: anyone with the file can then open every vault entry).
- **Key from `VAULT_KEY`:** it is never written to an archive. The manifest records `"vaultKey": "env"` and a restore reminds you to set the same `VAULT_KEY`.

After a restore, the summary says how many active vault entries the available key can open, and warns when MCP server credentials, sealed with the same key, need another one.

## Back up

```bash
nightporter backup [--out <file>|-] [--passphrase-file <file>] [--include-workspace] [--include-vault-key] [--keep <n>]
nightporter backup verify <file|-> [--passphrase-file <file>]
```

- Without `--out` the archive goes to `DATA_DIR/backups/backup-<time>.npbak` (mode 0600, folder 0700). That folder is inside `DATA_DIR`, so the agent's tools cannot read it, but it is on the same disk: copy archives elsewhere.
- `--out -` writes the archive to stdout and the summary to stderr.
- `--keep <n>` keeps the newest `n` archives in `DATA_DIR/backups` and deletes older ones. The daily backup counts these too.
- `backup verify` reads the header, decrypts, checks every checksum against the manifest, runs `PRAGMA integrity_check` on the database in a temporary folder under `DATA_DIR/backups`, and prints the manifest summary. It exits non-zero on any problem, including a backup whose schema is newer than this build.

The service can keep running during a backup.

### Natively and under systemd

Run it as the service user with the service's environment, as the [systemd guide](setup/linux-systemd.md) does for `doctor`:

```bash
cd /opt/nightporter
sudo sh -c 'set -a; . /etc/nightporter/env; BACKUP_PASSPHRASE_FILE=/etc/nightporter/backup-pass; exec sudo -E -u nightporter "$(command -v bun)" dist/cli.js backup'
```

The passphrase file must be readable by `nightporter`: `sudo chown nightporter /etc/nightporter/backup-pass`, mode 600, in a folder `nightporter` may enter (the guide makes it `root:nightporter`, mode 750). For the daily backup, set `BACKUP_PASSPHRASE_FILE` and `BACKUP_COPY_DIR` in `/etc/nightporter/env`, and add the copy folder to `ReadWritePaths=` with `systemctl edit nightporter`. No timer is needed.

### In Docker

The container's root filesystem is read-only and `DATA_DIR` lives in the `agent-data` volume. Stream the archive to the host instead of writing it inside:

```bash
# from the install directory, with the agent running
./scripts/setup.sh backup --passphrase-file ~/.nightporter-backup-pass
# or by hand
umask 077
BACKUP_PASSPHRASE="$(cat ~/.nightporter-backup-pass)" \
  docker compose exec -T -e BACKUP_PASSPHRASE agent bun dist/cli.js backup --out - > nightporter-$(date -u +%Y%m%dT%H%M%SZ).npbak
```

`setup.sh backup` saves to `backups/` in the install directory (mode 0600), then verifies the file in the container. `-e BACKUP_PASSPHRASE` passes the variable by name, so the value never appears in a process list. Do not put `BACKUP_PASSPHRASE` in `.env`: Compose hands `.env` to the agent.

An archive written inside the container (without `--out -`) lands in the volume at `/var/lib/nightporter/data/backups/`. Copy it out with `docker compose cp agent:/var/lib/nightporter/data/backups/<file> .`.

A host cron entry for a nightly backup:

```cron
15 3 * * * cd /home/me/nightporter && mkdir -p backups && ./scripts/setup.sh backup --passphrase-file /home/me/.nightporter-backup-pass >>backups/backup.log 2>&1
```

## Restore

```bash
nightporter restore <file|-> [--passphrase-file <file>] [--force] [--no-stop]
```

On a new machine you can restore before `init`: the data goes [where `init` then looks for it](configuration.md#where-files-are-kept).

A restore:

1. Refuses while a worker lease on the target database is live, that is while the service is running (or within 30 seconds of a crash).
2. Refuses when `DATA_DIR` already holds data, unless `--force`.
3. Extracts everything into `DATA_DIR/.restore-<time>/`, rejecting absolute paths, `..`, links, duplicates and anything outside `data/` and `workspace/`. It checks every file against the manifest, runs `integrity_check` on the database, and refuses a database whose schema version is not this build's. Nothing in `DATA_DIR` has changed yet.
4. Moves the current contents of `DATA_DIR` to `DATA_DIR/backups/pre-restore-<time>/` and the restored files into `DATA_DIR`. `browser-profile/`, `sdk-home/`, `secrets/` and `update.json` stay where they are, and so does `checkpoints/` when the archive has none. If the archive brings another vault key, it replaces the one in `secrets/` and the files there are encrypted again with it; a copy of the folder as it was goes to `pre-restore-<time>/secrets/`. Every move is a rename inside `DATA_DIR`, so this works when `DATA_DIR` is a Docker volume or a mount point, and the old data stays out of the agent's reach. A `RESTORE.json` in that folder says what happened; if the restore was cut off half way, move the files back by hand. With a workspace in the archive, the current workspace moves to `pre-restore-<time>/workspace/`.
5. Opens the database and makes in-flight state safe:

| Restored state | After restore | Why |
| --- | --- | --- |
| What was last read on Discord | Forgotten | Messages since the backup may have been handled already; the agent reads new ones only. |
| Events `running` | `pending` again, or `dead` once out of attempts (the same rule as crash recovery) | No run survives a restore. |
| Outbox `sending` | `failed`, with `meta.uncertain = true` and an explanation | The message may have been delivered after the backup was taken. It is never re-sent on its own. Check the receiver, then `nightporter outbox reconcile <id> missing` the ones that did not arrive. |
| Outbox ids | New messages get much higher ids (they continue from the time of the restore) | A receiver recognises repeats by the id. A message sent after the backup may have used the next one, and a new message under it would be dropped. |
| Approvals `pending` past their expiry | `expired` | As the runtime would on its next pass. Unexpired approvals stay pending. |
| Wallet holds still open | Released | The run that placed them is gone. |
| Worker lease | Expired (the fence is kept) | The next `serve` takes it at once. |
| `STOP` | Created, unless `--no-stop` | Nothing runs or sends until you run `nightporter resume`. |

It prints a summary: pending events, pending approvals, queued and uncertain outbox messages, active timers, whether the vault opens with the available key, where the previous data went, and what to do next.

### When the database is damaged

A disk fault or a power cut can leave a `runtime.db` that SQLite cannot read. The agent then does not start, and logs `the database ... is damaged`. `nightporter doctor` names the newest backup and the command to restore it. Stop the agent first, so that it does not start again halfway:

```bash
nightporter service stop
nightporter restore ~/.nightporter/data/backups/backup-<time>.npbak --force
nightporter service start && nightporter resume
```

The damaged file is kept in `pre-restore-<time>/`.

### Restore natively

```bash
sudo systemctl stop nightporter
cd /opt/nightporter
sudo sh -c 'set -a; . /etc/nightporter/env; BACKUP_PASSPHRASE_FILE=/etc/nightporter/backup-pass; exec sudo -E -u nightporter "$(command -v bun)" dist/cli.js restore /path/to/backup.npbak --force'
sudo systemctl start nightporter   # starts paused: STOP is set
```

### Restore in Docker

```bash
docker compose stop agent
BACKUP_PASSPHRASE="$(cat ~/.nightporter-backup-pass)" \
  docker compose run --rm -T -e BACKUP_PASSPHRASE agent restore - --force < backups/nightporter-20261220T031500Z.npbak
docker compose up -d agent
```

`docker compose run` uses the same image, environment and volume as the service. The entrypoint is `bun dist/cli.js`, so `restore` is the command.

### After a restore

1. Read the summary's `warnings`. Set `VAULT_KEY` if the backup says `"vaultKey": "env"`.
2. `nightporter doctor` (in Docker: `docker compose exec agent bun dist/cli.js doctor`).
3. `nightporter approval list`: approve or deny what is still waiting.
4. `nightporter outbox list`: for each row marked `uncertain`, check whether it arrived, then `nightporter outbox reconcile <id> missing` or leave it.
5. `nightporter routine list` and `nightporter metrics`: timers that fell due while the backup sat on a shelf fire as soon as the agent resumes.
6. `nightporter resume`.
7. When you are happy, delete `DATA_DIR/backups/pre-restore-<time>/`.

## Schema versions

The schema is created once, in an empty database, and its version is stored in SQLite's `PRAGMA user_version`. On start, a build refuses a database with any other version, before changing anything, with `database schema N does not match this build (M)`. `nightporter db status` (and `doctor`, under `database`) shows the stored and supported versions and the result of `integrity_check`.

There are no migrations. When a build changes the schema, either keep running the build that wrote the database, or start with an empty `DATA_DIR`. A backup restores only into a build with the same schema version. Memory files are not versioned: copy `memory/` across to keep them.
