# SoundBucket CLI

Reference for the `soundbucket` command: backups, restore, configuration and storage checks, user
management, the first-run setup token.

Source of truth: `apps/server/src/cli.ts` and `apps/server/src/cli-users.ts`. Built on `commander`.

## How to run it

The Docker image has no `soundbucket` command on its `PATH`. Run the built file directly.

- Working directory in the image: `/app/apps/server`.
- Entry point: `node dist/index.js`. The image runs it under `tini`.
- Default command: `serve`. Commands below replace it.

Prefixes used in the examples below.

Docker Compose (service name `soundbucket`, from `docker-compose.yml`):

```sh
docker compose exec soundbucket node dist/index.js <command> [options]
```

Kubernetes (namespace `soundbucket`, deployment `soundbucket`, from `deploy/k8s/`):

```sh
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js <command> [options]
```

Other notes:

- Settings come from the container environment: `.env` under Compose, the `soundbucket-config` and
  `soundbucket-secrets` objects under Kubernetes. Commands never take secrets as arguments.
- Password prompts need a terminal: add `-it` to `docker compose exec` or `kubectl exec`.
  For piped input, use `-T` (Compose) or `-i` (kubectl) and `--password-stdin`.
- `node dist/index.js --help` and `node dist/index.js <command> --help` print usage.
- `serve` runs the server. Do not run it with `exec`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success. |
| 1 | Failure. The command ran but did not succeed, for example a missing user or a failed backup. |
| 2 | Configuration or usage error. For example, a bad environment variable or an unknown option. |

Errors are printed to stderr as `error: <message>`.

## Command summary

| Command | Needs the database | Needs the server stopped | Writes |
| --- | --- | --- | --- |
| `config check` | No | No | No |
| `storage check` | No | No | No (read-only) |
| `backup create` | Yes | No | Backup in storage |
| `backup list` | No | No | No |
| `backup verify [name]` | No | No | No (downloads only) |
| `backup prune` | No | No | Deletes old backups |
| `restore` | No | Yes | Replaces the database |
| `user create <username>` | Yes | No | Yes |
| `user list` | Yes | No | No |
| `user reset-password <username>` | Yes | No | Reset record |
| `user reset-totp <username>` | Yes | No | Yes |
| `user disable <username>` | Yes | No | Yes |
| `user enable <username>` | Yes | No | Yes |
| `user passkeys <username>` | Yes | No | No |
| `user remove-passkey <username> <id\|--all>` | Yes | No | Yes |
| `user quota <username>` | Yes | No | Yes with options |
| `user drive-limit <username> <n\|default>` | Yes | No | Yes |
| `drive list` | Yes | No | No |
| `drive disconnect <username>` | Yes | Yes (it cannot clear the running server's token cache) | Wipes secrets (with `--revoke`, also calls Google) |
| `uploads list` | Yes | No | No |
| `uploads reconcile` | Yes | No | Ledger only (HeadObject reads) |
| `lidarr status` | Reads counts | No | No |
| `lidarr test` | Reads counts | No | No (read-only calls to Lidarr) |
| `setup-token` | Yes | No | Setup token |
| `import-abs` | Yes | No | Dry run writes nothing. `--apply` writes progress, bookmarks and podcast subscriptions. |
| `serve` (default) | Creates it | n/a | n/a |

"Needs the database" means the SQLite file must already exist. The server creates and migrates it on first
start.

---

## config check

Validates the environment and prints the settings. Secrets are replaced with `[redacted]`.

- Options: none.
- Output: JSON on stdout. Warnings are printed to stderr as `warning: ...`.
- Exit: 0 when valid. 2 when the environment is invalid, with one line per problem.

```sh
docker compose exec soundbucket node dist/index.js config check
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js config check
```

## storage check

Read-only report on the media bucket. It never writes, and it never changes the bucket's CORS settings.

- Options:
  - `--prefix <prefix>`: count objects under this prefix. Default is the whole bucket.
  - `--max-objects <n>`: stop counting after this many objects. Default `10000`. Must be a positive integer.
- Output:
  - Whether the bucket is reachable.
  - The top-level prefixes.
  - The object count and total size under `--prefix`. The count says "at least" when it stops early.
  - A CORS note. It is informational only and does not change the exit code.
- Exit: 1 when the bucket cannot be reached. 2 for a bad `--max-objects`.

```sh
docker compose exec soundbucket node dist/index.js storage check --prefix music/ --max-objects 50000
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js storage check
```

## backup create

Makes a backup now, in the backup target: the backup bucket, or the local backup directory when
`SB_BACKUP_TARGET=local`.

- Options: none.
- Output: `created <name> (<size>) in <target>`.
- Needs the database file. It does not need the server stopped. SQLite handles the second reader.
- Exit: 1 on failure.

```sh
docker compose exec soundbucket node dist/index.js backup create
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js backup create
```

Scheduled backups run inside the server. The defaults are at 03:00 and 15:00. See `SB_BACKUP_CRON`.

## backup list

Lists backups, newest first.

- Options: none.
- Output: a header with the target and the count, then one line per backup: `<name>  <size>  <ISO date>`.
- Exit: 0.

```sh
docker compose exec soundbucket node dist/index.js backup list
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js backup list
```

Backup names look like `soundbucket-<date>.sqlite.zst`.

## backup verify [name]

Downloads a backup, checks it, and reports the result. It does not need the database.

- Argument: `name` (optional). Default is the newest backup.
- Output: `<name>: OK`. On failure the command prints `verification of <name> FAILED: <reason>`.
- Exit: 0 when OK. 1 when the check fails or there are no backups.

```sh
docker compose exec soundbucket node dist/index.js backup verify
docker compose exec soundbucket node dist/index.js backup verify soundbucket-2026-11-07T03-00-00Z.sqlite.zst
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js backup verify
```

Verification also runs on a schedule (`SB_BACKUP_VERIFY_CRON`, default Sunday 04:30).

## backup prune

Deletes backups that fall outside the retention policy. The server also prunes after each backup.

- Options: none.
- Retention comes from `SB_BACKUP_KEEP_RECENT` (default 14), `SB_BACKUP_KEEP_WEEKLY` (default 8) and
  `SB_BACKUP_KEEP_MONTHLY` (default 6).
- Output: `kept <n>, deleted <m>`, then one `deleted <name>` line for each deletion.
- Exit: 0 on success, 1 on failure.

```sh
docker compose exec soundbucket node dist/index.js backup prune
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js backup prune
```

## restore

Restores the database from a backup. The server must be stopped: the command takes the same lock the
server holds, and errors out without restoring if the server is running.

- Options:
  - `--name <name>`: the backup to restore. Default is the newest valid backup. Invalid backups are skipped.
  - `--force`: replace an existing database. Without it, the command refuses when a database exists.
    The old database is moved aside, not deleted. Its path is printed.
- Output: `restored <name> into <db path>`, then one line for each database moved aside.
- Exit: 1 when the server is running, when the database exists without `--force`, when there are no
  valid backups, or when the backup fails its check.

With Docker Compose, stop the service, then run restore in a one-off container. The data volume is shared.

```sh
docker compose stop soundbucket
docker compose run --rm soundbucket restore --force
docker compose run --rm soundbucket restore --name soundbucket-2026-11-07T03-00-00Z.sqlite.zst --force
docker compose start soundbucket
```

With Kubernetes, scale the deployment to 0, then run restore in a pod that mounts the same data volume
(`soundbucket-data`). The repository does not include that pod manifest. Check your volume setup before
you run it.

```sh
kubectl -n soundbucket scale deploy/soundbucket --replicas=0
# run `node dist/index.js restore --force` in a pod that mounts the soundbucket-data volume
kubectl -n soundbucket scale deploy/soundbucket --replicas=1
```

---

## user create <username>

Creates a user. The username is trimmed and lower-cased. It must be 3 to 32 characters of `a-z`,
`0-9`, `.`, `_` or `-`.

- Argument: `username`.
- Options:
  - `--admin`: make the user a server administrator. Default is a normal user.
  - `--password-stdin`: read the password from stdin. Reads one line. The trailing newline is removed.
- Password: 12 to 256 characters, and not the same as the username. On a terminal, the command asks
  twice. Without a terminal, `--password-stdin` is required.
- Effects:
  - Marks first-run setup as done. The `POST /api/setup` route stops working after this.
  - If policy requires two-factor for this user, the output says they must set it up at first login.
- Output: `created user <name>` or `created admin user <name>`.
- Errors: a taken username, an invalid username, or a weak password. Exit 1.

```sh
# Docker Compose: prompts for the password (needs -it)
docker compose exec -it soundbucket node dist/index.js user create alice --admin

# Docker Compose: password from stdin (needs -T)
printf '%s\n' "$PASSWORD" | docker compose exec -T soundbucket node dist/index.js user create bob --password-stdin

# Kubernetes: prompts for the password (needs -it)
kubectl -n soundbucket exec -it deploy/soundbucket -- node dist/index.js user create alice --admin

# Kubernetes: password from stdin (needs -i)
printf '%s\n' "$PASSWORD" | kubectl -n soundbucket exec -i deploy/soundbucket -- node dist/index.js user create bob --password-stdin
```

The command fails before it asks for a password when the database does not exist yet.

## user list

Lists all users.

- Options: none.
- Output: a count line, then one line per user, with tab-separated fields:
  `<username>	<admin|user> <active|disabled> <2fa|no-2fa>	<created at, ISO>`.
- Exit: 0.

```sh
docker compose exec soundbucket node dist/index.js user list
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js user list
```

## user reset-password <username>

Makes a one-time password reset link. It is valid for 24 hours. It works once.

- Argument: `username`.
- Output:
  - If `SB_PUBLIC_URL` is set: `reset link: <SB_PUBLIC_URL>/reset/<token>`.
  - If it is not set: a warning on stderr, and `reset code: <token>` on stdout.
  - Then `expires: <ISO time>`.
- Exit: 1 when the user does not exist.

```sh
docker compose exec soundbucket node dist/index.js user reset-password bob
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js user reset-password bob
```

Anyone with the link can set the password. Send it over a private channel. When the link is used, all of
the user's sessions end.

## user reset-totp <username>

Turns off two-factor, deletes the recovery codes, and ends all of the user's sessions. If policy still
requires two-factor for the user, they must set it up again at next login.

- Argument: `username`.
- Output: `two-factor authentication reset for <name>; all their sessions ended`.
- Exit: 1 when the user does not exist.

```sh
docker compose exec soundbucket node dist/index.js user reset-totp bob
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js user reset-totp bob
```

## user disable <username>

Disables a user and ends all of their sessions. Disabled users cannot log in.

- Argument: `username`.
- Output: `disabled <name>`.
- Errors: `cannot remove or disable the last active admin` when the user is the only active admin. Exit 1.

```sh
docker compose exec soundbucket node dist/index.js user disable bob
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js user disable bob
```

## user enable <username>

Re-enables a disabled user. It does not restore sessions. The user logs in again.

- Argument: `username`.
- Output: `enabled <name>`.

```sh
docker compose exec soundbucket node dist/index.js user enable bob
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js user enable bob
```

## user passkeys <username>

Lists a user's passkeys: one line each with the id, name, when it was created and last used, whether it
is synced, and the host it was made for (`(other host)` when that is not the host of `SB_PUBLIC_URL`, so
it cannot sign in here). No credential ids or keys are shown. The CLI never registers passkeys.

```sh
docker compose exec soundbucket node dist/index.js user passkeys bob
```

## user remove-passkey <username> <id>

Removes one passkey by the id `user passkeys` shows, or all of them with `--all` (and no id). Sessions
are not ended (use the admin page's "Revoke sessions" for that). Audited as `passkey.remove`.

- Exit: 1 when the user or the passkey does not exist, or when neither an id nor `--all` is given.

```sh
docker compose exec soundbucket node dist/index.js user remove-passkey bob 6f1c...
docker compose exec soundbucket node dist/index.js user remove-passkey bob --all
```

## setup-token

Prints a new one-time setup token. It works only while there are no users. Each new token replaces the
earlier one, including the one printed in the server log at start-up. The token is used with
`POST /api/setup`.

- Options: none.
- Output: the token on stdout. A warning on stderr says the earlier token is replaced.
- Exit: 1 when users already exist (`setup is already complete: users exist`).

```sh
docker compose exec soundbucket node dist/index.js setup-token
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js setup-token
```

Setup is normally done through the web or `POST /api/setup`; `user create --admin` is the CLI alternative.

---

## import-abs

Imports listening progress and bookmarks from an audiobookshelf (ABS) v2.36.1 database into a SoundBucket
audiobook library, and, with `--podcast-library`, the podcast subscriptions into a podcast library. It uses
only the two databases (no bucket access), takes no process lock and is safe next to a running server. The
ABS file is opened read-only and never copied or written. The importer never reads ABS password hashes or
tokens.

Run a scan of the library first: the importer matches ABS books to scanned items.

```sh
docker compose exec soundbucket node dist/index.js import-abs --db /data/abs/absdatabase.sqlite \
  --library Audiobooks --user-map alice=alice --user-map bob=robert --prefix-strip /audiobooks
# then, when the report looks right:
docker compose exec soundbucket node dist/index.js import-abs ... --apply --report /data/abs-import.json
```

- Options:
  - `--db <path>`: the ABS sqlite file. Required.
  - `--library <name|id>`: the SoundBucket audiobook library (type Audiobooks, `kind: book`). Any other type (Sermons,
    Music, Podcasts) is refused before the ABS database is read or anything is written, with an error naming the library and its type, for example
    "library Sermons is a sermons library, not an audiobook library". Sermons items are one per file while ABS books are
    folders, so import into the audiobook library. Optional when `--podcast-library` is given. At least
    one of `--library` and `--podcast-library` is required.
  - `--podcast-library <name|id>`: the SoundBucket podcast library to import podcast subscriptions into. See
    "Podcast subscriptions" below.
  - `--user-map <abs_username>=<sb_username>`: repeat for each user. Required at least once, also for a
    podcast-only import. ABS users with progress that are not mapped are listed and skipped.
  - `--prefix-strip <string>`: removed from the front of ABS paths before matching.
  - `--abs-library <name|id>`: the ABS library to read. Needed only when the ABS database has more than one book
    library.
  - `--apply`: write the changes. The default is a dry run that prints the report and writes nothing.
  - `--report <file>`: write the full report as JSON. With only `--library` (or only `--podcast-library`) the
    file holds that one report. With both flags it holds `{books, podcasts}`.
- Matching, first hit wins, within the chosen ABS library: the ABS relative path against the item's folder, then
  ASIN, then ISBN, then the normalised title with the first author. More than one candidate at a step is
  ambiguous and the book is skipped. Ambiguous and unmatched books are listed with their ABS path and title.
- Progress uses the same last-write-wins rule as the API, so a newer SoundBucket row is never overwritten and
  running `--apply` again changes nothing. Imported rows use the device id `abs-import` and write no play
  history. Bookmarks already present within one second and with the same note are skipped. Episode progress is
  counted as skipped. ABS keeps bookmarks as a JSON array on `users.bookmarks`; that is the only shape read.
- Output: per user, the books matched by each rule, ambiguous and unmatched books, progress rows created,
  updated or skipped because they are newer, and bookmarks created or skipped. Then totals.
- Audit: `--apply` writes one `import.abs` event per SoundBucket user (counts only, `actor: "cli"`).
- Exit: 0 on success. 1 for a precondition, such as an unknown library or user, a library with no scanned
  items, or an unreadable file. 2 for a usage error or a schema that is not the expected ABS layout (the
  missing table or column is named).

### Podcast subscriptions

`--podcast-library` imports the feed subscriptions of ABS podcasts (the real ABS database has one podcast, no
episodes and no podcast progress, so there is nothing else to bring over). It can run together with
`--library` in one command, or alone.

```sh
docker compose exec soundbucket node dist/index.js import-abs --db /data/abs/absdatabase.sqlite \
  --podcast-library Podcasts --user-map alice=alice
```

- For each ABS library item of media type `podcast` that has a feed URL, it creates a podcast in the named
  SoundBucket podcast library: `stream` storage, feed status `pending`, due for polling at once. The title
  comes from ABS until the first poll replaces it.
- Every `--user-map` user follows each imported show. This is why a podcast import needs at least one
  `--user-map`.
- It is idempotent. A feed already in the library (same normalised URL) is counted as `existing`, and missing
  follows are added.
- No network is used at import time, in a dry run or with `--apply`. The server's poller fetches the feeds
  afterwards, under the SSRF policy (see `docs/OPERATIONS.md`). A feed that the policy refuses shows up as
  a feed error on the show.
- An ABS podcast with no feed URL, or one that is not a valid http(s) URL, is listed and skipped.
- ABS podcast episode progress rows are not imported, because episodes cannot be matched without episodes.
  They are counted in the report line `podcast episode progress skipped: N`.
- The target must be a podcast library, otherwise exit 1. `--apply` writes one `import.abs` event per mapped
  user (counts only: shows created, shows existing, episode progress skipped).

## Audit

Changes made by these commands go to the audit log with an empty actor; the details include
`"actor": "cli"` and the local operating system user name. See `GET /api/admin/audit` in `docs/API.md`.

`reset-password` writes `password.reset.create`. `reset-totp` writes `totp.reset`. `disable` and `enable`
write `user.disable` and `user.enable`. `user create` writes `user.create`. `import-abs --apply` writes `import.abs`.

## user quota <username> (phase 5)

```
soundbucket user quota <username> [--libraries N] [--storage 10GB]
```

(`users` is an alias of `user`.) Shows, and with options changes, how much a user may upload: the number of
libraries they may create (0 to 1000) and their storage allowance (`10GB`, `500MB`, `1.5TiB` or a byte count;
units are binary). Without options it only prints the current allowance and use, for example
`ben: libraries 1 of 2, storage 3.2 GB of 10 GB used`. Administrators have no limits. Allowances start at zero for
everyone, so nobody uploads until an admin sets one. Works while the server runs and writes `user.update`
with the old and new values. Lowering a limit below current use blocks new uploads only; nothing is deleted.

## uploads list (phase 5)

Lists open and completing upload sessions of every user (id, status, user, library, files, size, last
activity). Read-only; works while the server runs.

## uploads reconcile [--user <username>] (phase 5)

Frees the quota of uploaded objects whose library was deleted and whose object is really gone from the bucket
(`HeadObject` per ledger row, at most 1000 per run). It never writes to the bucket (the storage client is forced
read-only), so it also works with `SB_S3_READ_ONLY=true`. The server runs the same check weekly.

## drive list (phase 6)

```
soundbucket drive list
```

One line per Google Drive connection: id, user, mode (`byo`, `service_account`, `server`), label, status
(`connected`, `needs_reconnect`, `revoked`, ...), the connected account's address (or the service account's), and the
number of libraries on it. **No secret is ever shown**; there is no command to display or export a credential.
Read-only; works while the server runs.

## drive disconnect <username> [--connection <id>] [--revoke] (phase 6)

```
soundbucket drive disconnect <username> [--connection <id>] [--revoke]
```

Wipes a user's Drive credentials: the secret columns are overwritten and set to null, the sealed upload-session URIs
are cleared and the block cache of the user's Drive libraries is deleted. The libraries stay (shown as
"Disconnected"); the owner can reconnect. Nothing in Drive is touched. Run it with the server **stopped**
(it does not clear the running server's in-memory token cache). Without `--revoke` it works offline and tells you the
token was not revoked at Google (the user can remove SoundBucket under Google Account → Security → Third-party
access); with `--revoke` it also calls Google's revoke endpoint using `SB_SECRET_KEY` to open the token (needs
network and the same key; a failed revoke does not stop the wipe). Writes `drive.disconnect_admin`.

## user drive-limit <username> <n|default> (phase 6)

```
soundbucket user drive-limit <username> <n|default>
```

Sets how many Drive libraries a user may own (0 to 50); `default` goes back to `SB_DRIVE_MAX_LIBRARIES_PER_USER`.
Administrators are never limited. Works while the server runs and writes `user.update`.

## lidarr status (phase 7)

```
soundbucket lidarr status
```

Prints the same JSON as `GET /api/admin/lidarr`: whether Lidarr is reachable and its version, whether
`SB_LIDARR_ROOT_FOLDER` matches a Lidarr root folder, whether the configured profiles exist, the last webhook
(time and event) and the open and pending request counts. The API key is never printed. Needs `SB_LIDARR_URL` (exit
1 otherwise). Read-only; works while the server runs (it opens the database only to read request counts).

## lidarr test (phase 7)

```
soundbucket lidarr test
```

Calls Lidarr's status, root folder and profile endpoints and says what is wrong in plain words: a refused API key,
an unreachable Lidarr (including a down Tailscale proxy), a bad URL base, a root folder that does not match, a
missing profile name, a library that is not a music library on S3. Exit 0 with "everything checks out", or exit 1
with one `problem:` line per finding. It also notes when the webhook password is unset or no webhook has been seen
yet. Makes no write calls to Lidarr.
