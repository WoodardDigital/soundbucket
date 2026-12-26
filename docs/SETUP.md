# Setup and configuration

This is the detailed setup guide. For the shortest path to a running server, see the
[Quick start in the README](../README.md#quick-start). For day-to-day operation see
[OPERATIONS.md](OPERATIONS.md); for the HTTP API see [API.md](API.md); for the command line see
[CLI.md](CLI.md); for Kubernetes see [KUBERNETES.md](KUBERNETES.md).

## Contents

- [About this release](#about-this-release)
- [Install](#install): [Requirements](#requirements), [Docker host](#docker-host),
  [Rootless Podman note](#rootless-podman-note), [Dev stack with MinIO](#dev-stack-with-minio),
  [Without containers](#without-containers), [Kubernetes](#kubernetes), [Cloudflare](#cloudflare)
- [Configuration](#configuration): [Secret key](#secret-key)
- [First run](#first-run)
- [Users, sign-in and 2FA](#users-sign-in-and-2fa)
- [Libraries](#libraries): [Audiobooks](#audiobooks), [Sermons](#sermons), [Music](#music), [Podcasts](#podcasts),
  [Uploads, quotas and user libraries](#uploads-quotas-and-user-libraries),
  [Google Drive libraries](#google-drive-libraries), [Google Drive: help for users](#google-drive-help-for-users)
- [Connecting Lidarr](#connecting-lidarr)
- [Offline downloads on phones](#offline-downloads-on-phones)
- [Read-only mode](#read-only-mode)
- [Bucket CORS](#bucket-cors)
- [Backups and restore](#backups-and-restore)
- [CLI](#cli): [User management](#user-management)
- [Endpoints](#endpoints)
- [Privacy notes](#privacy-notes)

## About this release

Phases 0 to 6 are built, server and PWA, and the app has two themes. Each phase adds:

- **Phase 0, foundations:** the server skeleton, SQLite metadata store, S3 access with a read-only guard,
  backups/restore, health and metrics endpoints.
- **Phase 1, users and auth:** local accounts, sessions, TOTP 2FA, invites and library sharing.
- **Phase 2, audiobooks:** audiobook scanning (folder conventions, `ffprobe`, chapters, covers, re-linking of
  renamed books), browse and search, direct-play stream URLs, a download proxy, progress, bookmarks and offline
  sync endpoints, and an audiobookshelf import (`import-abs`), all as a JSON API.
- **Phase 3, music libraries:** a tag-first scanner (one folder is one album, disc folders merged, artists,
  covers, re-linking of renamed albums and files), albums, artists, songs and music search, track streaming and
  download, private **playlists** that their owner can reorder, and a play history for Home shortcuts. Music is
  read-only on the bucket, like everything else, and works with `SB_S3_READ_ONLY=true`. Optional **MusicBrainz and
  Cover Art Archive enrichment** is **off by default** because it sends album and artist names to third parties:
  read the [privacy statement](OPERATIONS.md#privacy-statement) before turning it on (`SB_MUSICBRAINZ_ENABLED`).
- **Phase 4a, podcast libraries:** the server polls RSS feeds, plays episodes straight from the publisher or from a
  copy it keeps in the bucket (per-feed `stream` or `preserve` mode, retention, pinning), proxies episodes for
  offline downloads and `http:` feeds, handles MP4 video episodes (audio by default, optional audio-only
  extraction), offers directory search to anyone with a podcast library, and tracks follows and episode progress.
  Anyone with access to a podcast library can add a show; the people who added it (and library and server admins)
  manage it. It is the one feature where the server makes outbound requests to addresses that others choose, so
  every fetch goes through an SSRF-safe client (public addresses only, ports 80 and 443; `SB_PODCAST_ALLOW_HOSTS`
  is the only exception). Podcasts work with `SB_S3_READ_ONLY=true` in stream mode only. See
  [Podcast libraries](OPERATIONS.md#podcast-libraries) and its privacy statement.
- **Phase 5, uploads:** admins, library admins and users with a _can upload_ grant add audio through the app,
  inside per-user storage allowances, into shared libraries or libraries of their own
  ([Uploads, quotas and user libraries](#uploads-quotas-and-user-libraries)).
- **Phase 6, Google Drive:** any allowed user attaches a folder from their own Google Drive as a library
  ([Google Drive libraries](#google-drive-libraries)).
- **Since then:** the Classic theme (light and dark) beside the default Modern theme, wider layouts
  for tablets and desktops ([`THEMES-SPEC.md`](THEMES-SPEC.md)), an Admin tab, admin-only name tags for users,
  bandwidth per user, and an install guide in the app.

The PWA lives in `apps/web` (see [`apps/web/README.md`](../apps/web/README.md), which also holds the manual browser
checklist for things only a real Android browser can show). How offline downloads behave on each phone is in
[Offline downloads on phones](#offline-downloads-on-phones). Shared API schemas live in `packages/api`. See
[`DESIGN.md`](DESIGN.md), [`API.md`](API.md), [`OPERATIONS.md`](OPERATIONS.md) and [`CLI.md`](CLI.md).

## Install

### Requirements

Node 24+ (container image: `node:24-bookworm-slim`), `ffmpeg`/`ffprobe` on the host when not using the
container. Full list: [OPERATIONS.md](OPERATIONS.md#requirements).

### Docker host

Production example: [`docker-compose.yml`](../docker-compose.yml) (reads `.env`, data in `./data`). Use it with a
`.env` (see [`.env.example`](../.env.example)) and `./data` on local disk (see the [Rootless Podman note](#rootless-podman-note)
for bind-mount ownership). Put Nginx Proxy Manager, Tailscale or Cloudflare in front, set `SB_PUBLIC_URL`, and list the
proxy's address in `SB_TRUSTED_PROXIES`. Upgrade with `git pull && docker compose up -d --build`: the server takes a
pre-migration backup, migrates, then serves. The step-by-step procedure is in
[OPERATIONS.md](OPERATIONS.md#first-setup), and upgrades are in [OPERATIONS.md](OPERATIONS.md#upgrades).
The compose files rotate the container log (`json-file`, 10 MB, 5 files), so it cannot fill the disk.

### Rootless Podman note

Everything works with rootless Podman through its Docker-compatible socket. Point the Docker CLI
at it with `DOCKER_HOST=unix://$XDG_RUNTIME_DIR/podman/podman.sock` or `docker --context podman`.
For Testcontainers also set `TESTCONTAINERS_RYUK_DISABLED=true`:

```sh
DOCKER_HOST=unix://$XDG_RUNTIME_DIR/podman/podman.sock TESTCONTAINERS_RYUK_DISABLED=true npm run test:integration
```

The integration tests use `docker.io/chainguard/minio:latest`; override with `SB_TEST_MINIO_IMAGE`.
They skip with a warning if no container runtime is reachable.

The data directory must be writable by uid 1000 (the `node` user in the image). Named volumes
just work. A **bind mount** such as `./data:/data` does not under rootless Podman, because your host
uid is mapped to root inside the container: add `userns_mode: keep-id` to the service (Podman only;
Docker rejects it) or run `podman unshare chown 1000:1000 ./data` once.

Plain `docker run` through the Podman socket (Docker CLI 29 with Podman 6) creates containers with a
pids limit of 1, so Node cannot start its threads (`uv_thread_create` assertion). Pass
`--pids-limit 2048`, or use `podman run`/`docker compose`, which are not affected.

### Dev stack with MinIO

Just trying it out? The dev stack runs SoundBucket against a local MinIO bucket:

```sh
# Rootless Podman: export DOCKER_HOST=unix://$XDG_RUNTIME_DIR/podman/podman.sock  (or `docker --context podman ...`)
docker --context podman build --load -t soundbucket:dev .   # --load: buildx builders do not load images by default
docker compose -f docker-compose.dev.yml up -d
curl localhost:8080/readyz
docker compose -f docker-compose.dev.yml down -v
```

The dev stack runs MinIO (`docker.io/chainguard/minio`, because the official `minio/minio`
images are no longer pullable), creates the buckets `soundbucket-media` and `soundbucket-backups`
with a one-shot `chainguard/minio-client` job, and starts SoundBucket against them. MinIO console:
http://localhost:9001 (`minioadmin` / `minioadmin`).

### Without containers

For the app itself without a container:

```sh
npm ci
cp .env.example .env   # edit; then export the variables, e.g. `set -a; . ./.env; set +a`
npm run dev            # tsx watch; or: npm run build && npm start
```

Requirements are listed above.

### Kubernetes

Manifests are in [`deploy/k8s/`](../deploy/k8s) (kustomize). The server is a singleton:
`replicas: 1`, `strategy: Recreate`, a ReadWriteOnce PVC on block storage (never RWX/NFS/CephFS), non-root uid/gid 1000
with `fsGroup: 1000`, read-only root filesystem (`/data` is the PVC, `/tmp` an `emptyDir`),
all capabilities dropped.

```sh
cp deploy/k8s/secret.example.yaml deploy/k8s/secret.yaml   # fill in; keep it out of git
$EDITOR deploy/k8s/configmap.yaml deploy/k8s/pvc.yaml      # endpoint, bucket, storageClassName
kubectl apply -f deploy/k8s/namespace.yaml -f deploy/k8s/secret.yaml
kubectl apply -k deploy/k8s
```

`secret.example.yaml` is deliberately not in `kustomization.yaml`. Probes: `startupProbe` and
`livenessProbe` on `/healthz` (the startup budget is 30 x 10 s, because auto-restore and migrations
run before the port opens), `readinessProbe` on `/readyz`. `SB_AUTO_RESTORE=true` means a fresh PVC
(lost node or volume) is rebuilt from the newest verified backup in the bucket; up to 12 h of user
state can be lost. Optional: `deploy/k8s/optional/servicemonitor.yaml` (Prometheus operator) and
`deploy/k8s/optional/cloudflared.example.yaml`. Preview the output with `kubectl kustomize deploy/k8s`.
The full guide is [KUBERNETES.md](KUBERNETES.md).

### Cloudflare

Either proxy the hostname (orange cloud) or use a Cloudflare Tunnel (no inbound ports). Points to know:

- **100 MB request body limit** (Free/Pro): uploads must be chunked (the PWA's default chunk is 50 MB). Never send a whole file in one request.
- **~100 s origin timeout** (HTTP 524) if no response starts: long work runs as background jobs that the client polls.
- **No caching of the API**: every `/api/*` response is `Cache-Control: no-store`; do not add cache rules for it.
- **Client IP**: set `SB_CLIENT_IP_HEADER=cf-connecting-ip` and `SB_TRUSTED_PROXIES` to the proxy
  that connects to SoundBucket. With a Tunnel that is `cloudflared`, so use its address or pod CIDR
  (e.g. the Docker network subnet or the cluster pod CIDR), not Cloudflare's ranges. The header is
  ignored from any other peer. Login rate limiting relies on this. Behind Cloudflare and Traefik
  use `SB_CLIENT_IP_HEADER=x-forwarded-for` instead (second-to-last entry, or the only one).
- **Playback goes straight to the bucket** via presigned URLs, not through Cloudflare. Only the API, the PWA and PWA transfers do.

`cloudflared` next to the server on a Docker host (token from the Zero Trust dashboard, in `.env`
as `CLOUDFLARE_TUNNEL_TOKEN`; point the tunnel's public hostname at `http://soundbucket:8080`):

```yaml
services:
  cloudflared:
    image: docker.io/cloudflare/cloudflared:latest # pin a version in production
    restart: unless-stopped
    command: tunnel --no-autoupdate run
    environment:
      TUNNEL_TOKEN: ${CLOUDFLARE_TUNNEL_TOKEN}
    depends_on:
      - soundbucket
```

Then set `SB_CLIENT_IP_HEADER=cf-connecting-ip` and `SB_TRUSTED_PROXIES` to the compose network's subnet.
More on Cloudflare and reverse proxies: [OPERATIONS.md](OPERATIONS.md#reverse-proxy) and
[KUBERNETES.md](KUBERNETES.md#client-ip-and-trusted-proxies).

## Configuration

All configuration is environment variables (see [`.env.example`](../.env.example)). Invalid
configuration exits with code 2 and lists every problem; check it with `soundbucket config check`.
Each variable's range and meaning is in [OPERATIONS.md](OPERATIONS.md#configuration). The upload settings
(`SB_UPLOAD_*`, `SB_USER_LIBRARY_*`) are in [OPERATIONS.md](OPERATIONS.md#uploads-and-user-libraries), and the
Google Drive settings (`SB_DRIVE_*`) are in [OPERATIONS.md](OPERATIONS.md#google-drive-libraries).

| Variable | Default | Notes |
| --- | --- | --- |
| `SB_DATA_DIR` | `/data` | SQLite DB, lock, tmp, local backups. **Local disk only**, never NFS/SMB. |
| `SB_HOST` / `SB_PORT` | `0.0.0.0` / `8080` | In Compose the port is published on all interfaces. With a reverse proxy on the same host, publish `127.0.0.1:8080:8080` instead (see the comment in `docker-compose.yml`). |
| `SB_PUBLIC_URL` | **required** | Public origin of this server: builds invite/reset links, CSRF origin check, secure-cookie default. |
| `SB_SECRET_KEY` | **required** | At least 32 characters; encrypts TOTP secrets and keys recovery-code hashes. See [Secret key](#secret-key). |
| `SB_REQUIRE_TOTP` | `admins` | `none` / `admins` / `all`. Users it applies to without TOTP get a session that can only enrol TOTP. |
| `SB_PASSKEYS` | `auto` | `auto` or `off`. Passkey sign-in works only when `SB_PUBLIC_URL` is `https://` with a domain name (or `http://localhost`), and only at that host. See [OPERATIONS.md](OPERATIONS.md#passkeys). |
| `SB_SESSION_IDLE_DAYS` / `SB_SESSION_MAX_DAYS` | `30` / `90` | Sliding idle expiry / absolute lifetime of sessions (device sessions too). |
| `SB_INVITE_DEFAULT_HOURS` | `72` | Default invite validity. |
| `SB_COOKIE_SECURE` | auto | `true` if `SB_PUBLIC_URL` is https, else `false`; set `true`/`false` to override. |
| `SB_AUDIT_RETENTION_DAYS` | `180` | Audit events older than this are deleted daily. |
| `SB_LOG_LEVEL` / `SB_LOG_PRETTY` | `info` / `false` | |
| `SB_TRUSTED_PROXIES` | | Comma-separated CIDRs (Fastify `trustProxy`). |
| `SB_CLIENT_IP_HEADER` | | Header with the real client IP (e.g. `cf-connecting-ip`); used only when the direct peer is in `SB_TRUSTED_PROXIES`. `x-forwarded-for` uses the rule in [KUBERNETES.md](KUBERNETES.md#client-ip-and-trusted-proxies): second-to-last entry, or the only one. |
| `SB_METRICS_TOKEN` | | If set, `/metrics` needs `Authorization: Bearer <token>`. |
| `SB_S3_ENDPOINT`, `SB_S3_BUCKET`, `SB_S3_ACCESS_KEY_ID`, `SB_S3_SECRET_ACCESS_KEY` | required | |
| `SB_S3_REGION` | `us-east-1` | |
| `SB_S3_FORCE_PATH_STYLE` | `false` | `true` for MinIO. |
| `SB_S3_READ_ONLY` | `false` | See [Read-only mode](#read-only-mode). |
| `SB_BACKUP_TARGET` | `s3` | `s3` or `local`. |
| `SB_BACKUP_S3_BUCKET` | media bucket | Bucket for backups. Same endpoint and keys unless you set the `SB_BACKUP_S3_*` connection below. |
| `SB_BACKUP_S3_PREFIX` | `_system/backups/` | |
| `SB_BACKUP_S3_ENDPOINT`, `SB_BACKUP_S3_REGION`, `SB_BACKUP_S3_FORCE_PATH_STYLE` | media values | Optional. Where backups go when they use their own account. Needs the key pair below (an endpoint without keys is a config error). |
| `SB_BACKUP_S3_ACCESS_KEY_ID`, `SB_BACKUP_S3_SECRET_ACCESS_KEY` | media keys | Optional. Set both or neither. When set, backups use their own S3 client, which `SB_S3_READ_ONLY` does not affect, and writes are limited to the backup prefix. |
| `SB_BACKUP_LOCAL_DIR` | `<data>/backups` | |
| `SB_UPLOADS_S3_ACCESS_KEY_ID`, `SB_UPLOADS_S3_SECRET_ACCESS_KEY` | unset | Optional. Set both or neither. Keep the media bucket read-only and let members upload into a separate bucket with its own key: needs `SB_USER_LIBRARY_BUCKET` (different from the media bucket). Writes are limited to that bucket. |
| `SB_UPLOADS_S3_ENDPOINT`, `SB_UPLOADS_S3_REGION`, `SB_UPLOADS_S3_FORCE_PATH_STYLE` | media values | Optional. Connection of the user-library bucket; needs the key pair above. |
| `SB_BACKUP_CRON` / `SB_BACKUP_VERIFY_CRON` | `0 3,15 * * *` / `30 4 * * 0` | Backup every 12 h; weekly restore-test. |
| `SB_BACKUP_KEEP_RECENT` / `_WEEKLY` / `_MONTHLY` | `14` / `8` / `6` | Retention. |
| `SB_BACKUP_MAX_AGE_HOURS` | `24` | Startup catch-up backup if the newest is older (0 = off). |
| `SB_AUTO_RESTORE` | `false` | Restore the newest valid backup if the DB file is missing at start. |
| `SB_MUSICBRAINZ_ENABLED` | `false` | Optional MusicBrainz and Cover Art Archive enrichment. Sends album titles, album artist names and MBIDs to them. Needs `SB_MUSICBRAINZ_CONTACT`. See [OPERATIONS.md](OPERATIONS.md#privacy-statement). |
| `SB_PLAY_MIN_SECONDS`, `SB_PLAYLIST_MAX_PER_USER`, `SB_PLAYLIST_MAX_TRACKS` | `30`, `200`, `5000` | Play-history threshold, playlists per user, tracks per playlist. More music settings: [OPERATIONS.md](OPERATIONS.md#music-and-playlists). |
| `SB_SHARES_ENABLED`, `SB_SHARE_MAX_MUSIC_SECONDS`, `SB_SHARE_MAX_SPOKEN_SECONDS`, `SB_SHARE_TTL_DAYS`, `SB_SHARE_MAX_ACTIVE_PER_USER`, `SB_SHARE_PLAYLIST_MAX_TRACKS`, `SB_SHARE_CACHE_MAX_MB`, `SB_SHARE_CACHE_IDLE_DAYS`, `SB_SHARES_DIR` | `true`, `60`, `300`, `30`, `100`, `200`, `4096`, `7`, `<SB_DATA_DIR>/shares` | Snippet sharing: members share a short clip of a song, episode, audiobook or sermon, or a whole playlist, as a public link. Switch, clip caps in seconds, link lifetime, active links per member, most songs in a shared playlist (`0` turns playlist sharing off), clip cache budget in MB (least recently served clips are evicted), days before an unplayed clip is deleted (`0` never), clip cache folder (not in backups). [OPERATIONS.md](OPERATIONS.md#snippet-sharing). |
| `SB_PODCASTS_ENABLED` | `true` | Podcast polling, discovery, proxy, preserve and extraction. `false` makes no podcast outbound request. All `SB_PODCAST_*` settings (poll schedule, size caps, retention grace, proxy, audio cache, discovery) are in [OPERATIONS.md](OPERATIONS.md#podcasts). |
| `SB_PODCAST_ALLOW_HOSTS` | empty | Hosts, IPs or CIDRs exempt from the podcast address and port rules (a feed on your own network). A security decision. See [OPERATIONS.md](OPERATIONS.md#the-outbound-address-policy). |
| `SB_DEV_NO_CACHE` | `false` | Development only: no-store web files, per-request file lookup, and devices drop their app caches. Never in production. See [OPERATIONS.md](OPERATIONS.md). |
| `SB_ANDROID_CERT_SHA256` | empty | SHA-256 fingerprints (comma-separated, `AA:BB:...`) of the Android app's signing certificates. When set, the server serves `/.well-known/assetlinks.json` so the app can open this server's links and use its passkeys (Android 14+). See [OPERATIONS.md](OPERATIONS.md#android-app-links). |

### Secret key

`SB_SECRET_KEY` (at least 32 characters, e.g. `openssl rand -base64 48`) must come from configuration (a compose `.env` or a Kubernetes Secret), never from the data directory. It encrypts users' TOTP secrets at rest and keys the recovery-code hashes. A database backup restored with the **same** key keeps 2FA working on a new host. If the key is lost or changed, TOTP verification fails and every user has to re-enrol 2FA (an admin can reset it). Keep a copy of the key somewhere safe, apart from the backups.

## First run

With no users in the database the server logs a one-time **setup token** at `warn` level
(`FIRST-RUN SETUP: ...`) on every start until setup is done. Use it once:

```sh
curl -X POST "$SB_PUBLIC_URL/api/setup" -H 'content-type: application/json' \
  -d '{"token":"<token from the log>","username":"admin","password":"at least 12 characters"}'
```

This creates the first admin and returns a session (cookie). It answers `409` once any user
exists. Alternatively create the admin from the CLI (see [User management](#user-management));
`soundbucket setup-token` prints a fresh token. Admins are then asked to set up TOTP (below).
`SB_PUBLIC_URL` is required: the server refuses to start without it. Cookie-authenticated writes
need an `Origin` matching it, or the header `X-SoundBucket-Client: web` (the PWA always sends it).
The full first-run walkthrough, including the web setup page, is in [OPERATIONS.md](OPERATIONS.md#first-run-and-the-setup-token).

## Users, sign-in and 2FA

- **Sessions** are random 32-byte tokens; only their SHA-256 is stored. Web clients get the cookie
  `__Host-sb_session` (HttpOnly, SameSite=Lax, Path=/, Secure; `sb_session` without Secure when
  `SB_PUBLIC_URL` is plain http and `SB_COOKIE_SECURE` is not true; Max-Age is the idle window). Devices (the Android app) log in with
  `"client": "device"` and receive `{token}` once in the body, then send `Authorization: Bearer <token>`
  (the bearer wins if a cookie is sent too). Idle expiry slides (`SB_SESSION_IDLE_DAYS`), the absolute
  lifetime is `SB_SESSION_MAX_DAYS`; users list and revoke their sessions at `/api/me/sessions`.
- **CSRF**: cookie-authenticated requests other than GET/HEAD/OPTIONS must carry an `Origin` (or
  `Referer`) matching `SB_PUBLIC_URL`; if it is unset they must send `X-SoundBucket-Client: web`.
  Bearer requests are exempt.
- **Login**: `POST /api/auth/login {username, password, client?, deviceName?}`. Unknown, disabled and
  wrong-password logins return the same `401 invalid_credentials`. With TOTP on you get
  `{mfaRequired, challenge}` (5 minutes, 5 attempts) and finish with
  `POST /api/auth/login/mfa {challenge, code | recoveryCode}`.
- **Rate limits** (per process, in memory): 10 failed logins per 15 min per (client IP, username) and
  50 per client IP; setup, invite and reset endpoints share a per-IP limit. Refusals are `429` with
  `Retry-After`. The client IP comes from `SB_CLIENT_IP_HEADER` only when the peer is in
  `SB_TRUSTED_PROXIES`, so configure both correctly behind a proxy. Check the `ip` field of the
  request log: under rootless Podman with a published port, every direct client shows up as the
  same internal address, so all of them would share one rate-limit bucket (one attacker could
  lock everyone out). Put a reverse proxy in front and trust it, as below.
- **TOTP policy** `SB_REQUIRE_TOTP`: `none`, `admins` (default) or `all`. A user the policy applies to,
  who has no TOTP yet, gets a _restricted_ session that can only use `/api/me`, `/api/auth/logout` and
  `/api/me/totp/*` (everything else is `403 mfa_setup_required`) until they enrol. They cannot turn TOTP
  off while the policy requires it. Enrolment returns 10 single-use recovery codes. A lost authenticator is
  fixed by an admin (`POST /api/admin/users/:id/totp-reset` or `soundbucket user reset-totp`).
- **If `SB_SECRET_KEY` changes**, passwords still work but TOTP codes and recovery codes stop verifying
  (the server logs `TOTP secret cannot be decrypted`); reset TOTP for the affected users.
- Users join by **invite link** (admin creates it, optionally with library grants or admin rights);
  password resets are admin-initiated one-time links valid for 24 hours. There is no email.
- Admins can give any user a private **name** (Admin, then the user, then _Name_) to recognise cryptic
  usernames, for example `xx_dragon42_xx` as "Uncle Dave". Only admins see it; the user never does.
- Admins also see bandwidth per user and overall in the Admin tab (Bandwidth): downloads, Google Drive playback
  and podcast proxying are measured exactly, streams played straight from your bucket are estimated from
  listening time ([OPERATIONS.md](OPERATIONS.md#bandwidth-per-user)).
- Every security-relevant event is written to an audit log (`GET /api/admin/audit`, kept
  `SB_AUDIT_RETENTION_DAYS`). A daily job removes expired sessions, challenges, invites and resets.

Route-by-route access rules and error codes are in [API.md](API.md#authentication).

## Libraries

A library has one type: **Audiobooks**, **Sermons**, **Music** or **Podcasts**. You choose it when you create the
library (Admin tab, Library tab, upload sheet or the Google Drive wizard) and it **cannot be changed afterwards**
(the server answers `400 kind_immutable`). A different type would group the files into different items, so
progress, downloads and pins would be lost. To change it, remove the library and add the folder again.

### Audiobooks

Audiobook libraries are scanned from folders in the bucket (folder conventions, `ffprobe` durations, chapters,
covers, re-linking of renamed books). Scanning, covers and known limits: [OPERATIONS.md](OPERATIONS.md#scanning-and-covers).

### Sermons

A sermons library is its own section in the app (Sermons in the sidebar and on Android), not part of Books. Each
audio file is one sermon. The first folder is the preacher and an optional second folder is the series
(`Preacher/Series/file.mp3`). The date preached is read from the file name or the tags. One list, newest first,
with preacher and series filters. Progress works like a podcast episode: played or unplayed, resume where you left
off. Sermons are not counted in listening stats or recommendations. Scan rules and the contract:
[SERMONS.md](SERMONS.md) and [Sermons libraries](OPERATIONS.md#sermons-libraries).

**Release note:** the upgrade that added Sermons (migrations 0031 and 0032) converts libraries that were made as
"Audiobooks with the sermons layout" into Sermons libraries in place. Links, progress, downloads and pins keep
working, and old `/books/<id>` links for a sermon redirect to `/sermons/<id>`. Dates preached are read when a
file is scanned. Files that did not change keep an empty date until a **full** scan of the library
(**Libraries → Full rescan** in the admin screens, on the web and in the Android app, which asks you to confirm; or `POST /api/libraries/:id/scan` with `{"full": true}`. The Rescan button next to it does a normal scan). Drive libraries also get a full rescan on the `SB_DRIVE_FULL_SCAN_CRON` schedule (weekly by default).
Rolling back past 0032 needs the pre-upgrade database snapshot
([Upgrades](OPERATIONS.md#upgrades)).

### Music

Music libraries are tag-first: one folder is one album, and tags decide the content. See
[Music libraries](OPERATIONS.md#music-libraries) for the layout, tag precedence, re-linking, and the optional
[MusicBrainz and Cover Art Archive enrichment](OPERATIONS.md#musicbrainz-and-cover-art-archive-enrichment-optional)
(off by default; see [Privacy notes](#privacy-notes)).

Music can be browsed by genre (Music → Genres), taken from the files' genre tags. When you upgrade to a version
with genres, the first normal scan of each music library reads the tags of every existing file once to fill them in
(see [Rescans and cost](OPERATIONS.md#rescans-and-cost)); nothing else about your albums, playlists or history
changes.

### Podcasts

Podcast libraries poll RSS feeds, play from the publisher or from a copy kept in the bucket (`stream` or `preserve`
mode), and enforce an SSRF-safe address policy on every fetch. Polling, storage modes, retention, playback sources,
video episodes and the audio cache: [Podcast libraries](OPERATIONS.md#podcast-libraries). A podcast library can also live in a user's Google Drive: [Podcast libraries on Drive](OPERATIONS.md#podcast-libraries-on-drive). The privacy points are in
[Privacy notes](#privacy-notes).

### Uploads, quotas and user libraries

Admins, library admins and users with a _can upload_ grant can add audio through SoundBucket: chunked,
resumable uploads are streamed into S3 multipart uploads under a staging prefix, probed, filed by the typed
hints (books) or the tags (music), copied into the library and scanned. Allowances (storage and number of
libraries) start at zero for everyone; an admin sets them (`soundbucket user quota`, the invite, or the Admin
screen). Users with an allowance can create their own libraries when `SB_USER_LIBRARY_PREFIX` is set. With
`SB_S3_READ_ONLY=true` every upload, library creation and delete is refused with `409 storage_read_only` before
anything is written. Nothing is overwritten, and SoundBucket deletes only objects it has a record of. Deleting a
library asks which you want: **Remove from SoundBucket** (database only, files stay) or **Delete files too** (a purge of
the objects SoundBucket recorded under that library's prefix, offered only when storage is writable and the library's
location overlaps nothing; it shows the count and size, needs the name typed and a tick, runs as a background job and
can be retried if it fails part-way). Drive libraries get only **Remove from SoundBucket**: their files stay in the owner's Google Drive.
Configuration (`SB_UPLOAD_*`, `SB_USER_LIBRARY_*`), the bucket policy, proxy settings, the lifecycle rule and
known limits: [OPERATIONS.md](OPERATIONS.md#uploads-and-user-libraries). Endpoints: [API.md](API.md).
Storage used is uploads plus the saved (preserved) podcast episodes of feeds a user added; the Library tab shows
library sizes and your allowance (`GET /api/storage/summary`).
**Release note:** existing library admins get no storage allowance from the upgrade, so they cannot upload until an
admin gives them one, and they cannot save podcast episodes either. Podcast feeds added before the adder was
recorded have no adder: admins and library admins manage them, and their saved copies count against nobody.

### Google Drive libraries

When an admin sets `SB_DRIVE_ENABLED=true`, users they allow (the per-user _can connect Google Drive_ flag) can
attach a **Google Drive folder** as a library using their own Google account: their own OAuth client, a service
account plus a shared folder, or the server's own app. The folder is scanned through Drive's changes feed, played
through the server (Range, block cache, limits) and uploaded to with resumable sessions that stage in a hidden
folder in their Drive and publish by moving the file. The bytes live in **their** Drive and count against **their**
Google storage, never the SoundBucket allowances or the bucket. Owners can share a Drive library with other users by
exact username (listeners only). Credentials are sealed with a key derived from `SB_SECRET_KEY`, only Google hosts
are ever contacted, nothing is ever permanently deleted in Drive, and **server admins can see, scan and play every
Drive library**, which the connect screen states plainly. Configuration (`SB_DRIVE_*`), modes and scopes, quotas,
the write guard, known limits and the facts to verify against Google's pages:
[OPERATIONS.md](OPERATIONS.md#google-drive-libraries). Endpoints: [API.md](API.md). Kubernetes:
[KUBERNETES.md](KUBERNETES.md#google-drive-libraries-phase-6). CLI: `soundbucket drive list|disconnect`,
`soundbucket user drive-limit`.

### Google Drive: help for users

Open **Library → Google Drive**. Only people an admin has allowed (the _can connect Google Drive_ setting) can connect a
Drive, and admins always can. If you don't see the row, ask an admin. There are three ways to connect, and the wizard
shows only the ones this server offers:

- **Sign in with Google** (when the server offers it with full access): click **Sign in with Google**, allow access,
  then click through your Drive folders and tap **Use this folder** on the one with your audio. Use the **Shared
  drives** tab for a Shared drive. Google may say it hasn't verified this app. That is expected: click **Advanced**,
  then **Go to SoundBucket**. You can still paste a folder link instead. If your Google account belongs to a
  school or company, its admin may need to allow SoundBucket first.
- **Quick connect** (when the server only offers limited access): one click with Google. SoundBucket makes a folder called
  _SoundBucket_ in your Drive. Put your audio in it with **Upload**. Files you drop into that folder in the Drive
  website are not visible to SoundBucket unless you choose them.
- **My own Google app**: the most flexible option and the one that can read any folder you choose. It takes about
  10 minutes in the Google Cloud Console. The wizard walks you through each click and gives you the exact
  redirect address to paste. Set the app's **Publishing status to _In production_**. In _Testing_ mode Google
  deletes the connection every 7 days and SoundBucket will ask you to reconnect each week.
- **Service account**: no Google sign-in. You create a robot account, download its key file, and share your
  folder with the robot's email address (Viewer). Service accounts cannot upload into a normal My Drive folder;
  uploads need a Google Workspace **Shared Drive** with the robot added as _Content manager_.

Read-only (play) is the default. Choose _Read and upload_ only if you want SoundBucket to add files; that permission
covers your whole Drive, even though SoundBucket only reads the folder you choose.

Things to know:

- **Your files stay in your Drive** and use your Google storage. Playing audio streams it through this server.
- **Server admins can see, scan and play every Drive library on this server**, and whoever runs the server holds the
  key that protects your Google credentials. Connect only to a server you trust.
- **Sharing** lets someone else listen to your Drive library. They can't see your account or other files, and you
  can remove them at any time. Their listening counts against your Google limits.
- **Disconnect** removes SoundBucket's access, asks Google to revoke it and deletes the saved credentials. Your
  files are not touched. You can also revoke access yourself at _Google Account → Security → Third-party access_.
- **Rename** (on a connection card in Library → Google Drive) changes the name shown for that connection, which helps
  tell several apart.
- **Remove** (same card) disconnects a connection and, if no library uses it, deletes it from the list. Libraries
  that used it stay and show as _Disconnected_ until you reconnect.
- **Delete library** removes the library from SoundBucket only. Nothing is deleted in Drive.
- **Needs reconnect** appears when Google ends the connection (you revoked it, your app's secret changed, or a
  Testing-mode app expired). Tap **Reconnect** on the library or the Drive page.

#### Add several folders at once

With a Google Drive connection that can browse folders, **Library → Google Drive → Add folders** lists the subfolders of
one folder you choose, and each can become its own library. SoundBucket fills in a type from the folder name
(for example "Sermons", "Podcasts", "Audiobooks", "Music"). Check every type before you create: it cannot be changed later.
A name it does not know is left unchecked and set to Audiobooks. The wizard for a single folder asks the same question
("What is in it?"), and offers **Sermons** beside Audiobooks, Music and Podcasts.

The first-run "Create your first library" step on the web offers the same four types (Audiobooks, Sermons, Music, Podcasts)
and says the type can't be changed later. Type the bucket folder that holds the media (case matters); Create waits for
it, and if the folder holds no files the library is still made but a warning says so. Podcasts start with `podcasts/`.
The Android app has no first-run library step: the first library is made on
the web, or under Admin → Libraries.

#### Make a podcast library in your Drive

You can keep podcast episodes in your own Google Drive instead of on the server.

1. Connect your Drive as above. Choose **Read and upload** (or Sign in with Google), because episodes are saved into the folder.
2. In the wizard, pick or paste a folder just for podcasts. Choose **Podcasts** as the kind. If Podcasts is greyed out,
   SoundBucket cannot write to that folder. Reconnect with uploads allowed or pick another folder.
3. Open **Podcasts** and add a feed. Choose **Save episodes** if you want copies in your Drive. New episodes are saved
   there as they come out.

Good to know:

- Copies use your Google storage. If your Drive is full, saving fails until you free space.
- Only you, the owner, can change what is saved. People you share the library with can follow, play and add feeds that
  only stream. Server admins can't change it either.
- Old copies go to your Google Drive **bin**. SoundBucket never deletes anything for good, and it only trashes its own
  files. Anything you drop into the folder yourself is ignored and left alone.
- If your Drive is disconnected, saving pauses and episodes play from the publisher. It resumes when you reconnect.

Before you rely on a Drive library, check the connection's status on its page and run a rescan after big changes
to your folder: a rescan picks up changes, and a full rescan lists the whole folder again.

## Connecting Lidarr

Optional. It connects SoundBucket to a **Lidarr you run on another host** so
that music Lidarr imports appears in SoundBucket within a minute, and so that members you choose can request
albums. SoundBucket never downloads anything, never talks to indexers or download clients, and never deletes
anything in Lidarr. Do the **Lidarr side first**, then SoundBucket. Nothing changes until `SB_LIDARR_URL` is set.

### Lidarr side

1. **A bucket write key for Lidarr only.** Create an access key limited to the media bucket with
   read and write. If your provider cannot limit keys to a prefix, it can write anywhere in that bucket: keep it on the
   Lidarr host and never give it to SoundBucket. SoundBucket's own key stays read-only and `SB_S3_READ_ONLY=true`
   stays on.
2. **Mount the bucket's `music/` prefix for Lidarr** with rclone, for example at `/music`: `--vfs-cache-mode full`,
   `--dir-cache-time 1m`, `--poll-interval 0` (S3 has no change notifications), as a systemd unit or container that
   starts before Lidarr. Downloads finish on local disk; Lidarr's import **copies** into the mount (hard links cannot
   cross filesystems) and the VFS cache uploads in the background.
3. **Lidarr settings.** Root folder = the mount (`/music`). Media Management: rename tracks on, **Use Hardlinks
   off**, album folder format containing the album title (the default `{Album Title} ({Release Year})` does).
   Metadata: write MusicBrainz tags (the default; SoundBucket matches by release-group MBID). Create or pick the
   quality and metadata profiles you will name in SoundBucket's configuration.
4. **Settings, Connect, Webhook.** URL `https://<your SoundBucket host>/api/hooks/lidarr`, method POST, username
   `lidarr`, password = the value you will give `SB_LIDARR_WEBHOOK_PASSWORD` (at least 24 characters). Triggers:
   On Grab, On Release Import, On Upgrade, On Rename, On Track Retag, On Album Delete, On Artist Delete, On Download
   Failure, On Import Failure (Lidarr 3.x names; older versions differ slightly). Use the **Test** button once SoundBucket is
   configured.
5. **Reachability.** SoundBucket must reach Lidarr (TCP, usually 8686) and Lidarr must reach SoundBucket's public
   HTTPS URL. On Kubernetes, put the Lidarr host on your tailnet and use the Tailscale operator's egress Service
   (see `KUBERNETES.md`, "Lidarr (phase 7)"). Do not put Lidarr on the public internet.

### SoundBucket

1. Choose the music library Lidarr feeds (the one whose prefix is the rclone mount's `music/`). Its id is in the
   admin library list.
2. Set (see `OPERATIONS.md` for every variable): `SB_LIDARR_URL`, `SB_LIDARR_API_KEY` (Lidarr, Settings, General),
   `SB_LIDARR_LIBRARY_ID`, `SB_LIDARR_ROOT_FOLDER` (exactly Lidarr's root folder, for example `/music`),
   `SB_LIDARR_LIBRARY_SUBFOLDER` when that root folder is a subfolder of the library (recommended: mount the
   bucket's `Music/Lidarr/` at `/music` and set `Lidarr`, so Lidarr never touches the existing files),
   optionally `SB_LIDARR_QUALITY_PROFILE`, `SB_LIDARR_METADATA_PROFILE`, and `SB_LIDARR_WEBHOOK_PASSWORD`.
3. Restart and run `soundbucket lidarr test`. It checks the connection, the key, the root folder and the profiles
   and explains anything wrong in plain words. The admin status route `GET /api/admin/lidarr` shows the same.
4. Press **Test** on Lidarr's webhook: the admin status shows "last webhook". Import one album by hand in Lidarr and
   it should be visible in SoundBucket within a minute.
5. Let members request: on the admin user page (or in an invite) set **Album requests** to Off, Needs approval or
   Automatic. Members also need access to the Lidarr library (a grant). Server admins and library admins of that
   library approve.

Cancelling a request only changes SoundBucket; to remove something, do it in Lidarr.

## Offline downloads on phones

Books, albums, playlists and podcast episodes can be downloaded in the app (the download button on each page;
**Library → Downloads** lists them). Files go through the server's download proxy into the browser's private
storage (OPFS), so the bucket needs no CORS. Downloads are Wi-Fi only by default (**Library → Downloads**).

- **Android (Chrome):** downloads keep going with the app closed, using Background Fetch in batches of 4 files
  with a system progress notification. If the browser refuses the next batch, the app finishes the rest itself
  the moment it is open.
- **iPhone and iPad (Safari, installed app):** needs **iOS 26 or later**; older versions can't write the files
  and the app says so instead of starting. There is no background downloading on iOS, so keep the app open
  until a download finishes (the screen is kept awake while it runs).
- **Desktop browsers:** the same as iPhone in Safari, Firefox and others; like Android in Chrome and Edge.

If a download fails, tap it to retry: it resumes where it stopped. A download that shows **Download failed**
straight away, with no progress, is a client problem, not the server: the server log will show no
`/download` request for it.

## Read-only mode

With `SB_S3_READ_ONLY=true` every non-read operation against the media bucket is refused
inside the S3 client (an allowlist of read commands; presigning a write is refused too).
Use it to point SoundBucket at a bucket you must not modify. SoundBucket never changes bucket
CORS. Podcasts in `stream` mode work read-only; `preserve`, pinning and clearing are refused with
`409 bucket_read_only`. Music works read-only too. The full rules, including what backups do in this mode, are in
[OPERATIONS.md](OPERATIONS.md#read-only-mode).

## Bucket CORS

SoundBucket does not require bucket CORS: browsers play audio through `<audio src=presigned>`
(no CORS needed) and PWA downloads/uploads go through the server (same origin). Some S3-compatible
providers don't support CORS policies at all (`GetBucketCors` returns HTTP 501).
`storage check` reports the bucket's CORS state for information only; on providers that support
it (e.g. Ceph) it also prints an optional suggested configuration. It never affects the exit code,
and `/readyz` does not check CORS.

Backups need somewhere to write: if the backup bucket is the media bucket, backups fall back to
local storage (with a warning); set `SB_BACKUP_S3_BUCKET` to a separate bucket to keep S3 backups.
To back up with a different account or endpoint (for example when the media key is read-only), also set
`SB_BACKUP_S3_ACCESS_KEY_ID` and `SB_BACKUP_S3_SECRET_ACCESS_KEY` (and `SB_BACKUP_S3_ENDPOINT` if it
differs). Backups then use their own client, even when `SB_S3_READ_ONLY=true`.

## Backups and restore

The database (SQLite) is the only state that is not in the bucket. Backups are zstd-compressed,
integrity-checked online-backup snapshots, stored with a sha256 and pruned with a
recent/weekly/monthly policy. They run on `SB_BACKUP_CRON`, at startup if stale, and before
migrations. The newest backup is restore-tested weekly.

```sh
soundbucket backup list              # what exists
soundbucket backup create            # take one now
soundbucket backup verify            # newest; or `verify <name>`: download, checksum, integrity check
```

**Restore on the same host** (server must be stopped; the CLI refuses while it is running):

```sh
docker compose stop soundbucket
docker compose run --rm soundbucket restore --force        # newest valid; or --name <backup>
docker compose start soundbucket
```

`restore` takes the same lock as `serve` for its whole run, so it refuses while the server is
running (also from another container sharing the volume) and the server cannot start mid-restore.
The lock is an OS file lock on `<data>/soundbucket.lock`, released automatically when the holder
exits, so a crash never leaves a stale lock. `--force` is needed only when a database exists; the old files are moved to
`soundbucket.db.pre-restore-<timestamp>*`, not deleted. Without `--name`, unusable (corrupt) backups
are skipped and the next older one is used.

**New host / lost disk:** configure the same S3 settings and set `SB_AUTO_RESTORE=true`. On start,
if `soundbucket.db` is missing, the newest backup that passes verification is restored; if the
bucket has no backups it starts fresh, and if backups exist but none is valid it refuses to start.
Alternatively run `soundbucket restore` manually before the first `serve`.

On SIGTERM the server stops the scheduler, waits up to 20 s for a running backup or verify, then
checkpoints and closes the database (the compose files set `stop_grace_period: 30s`). Files left in
`<data>/tmp` by an interrupted run are removed at the next start.

Before applying migrations to an existing database, a local snapshot
`<data>/backups/pre-migrate-<timestamp>.sqlite` is written (and an S3 backup tagged `pre-migration`
when the target is S3).

The full runbook, with the steps for each case, is in [OPERATIONS.md](OPERATIONS.md#restore-runbook).

## CLI

The `soundbucket` command. Each subcommand, its flags and its output are in [CLI.md](CLI.md).

```
soundbucket serve                       # default
soundbucket config check                # validate + print redacted config
soundbucket storage check [--prefix p] [--max-objects n]   # read-only bucket report (CORS shown for information)
soundbucket backup create|list|verify [name]|prune
soundbucket restore [--name n] [--force]
soundbucket user create <username> [--admin] [--password-stdin]
soundbucket user list | reset-password <username> | reset-totp <username> | disable <username> | enable <username>
soundbucket setup-token
soundbucket lidarr status | test         # phase 7, see docs/CLI.md
soundbucket import-abs --db <abs.sqlite> [--library <book lib>] [--podcast-library <podcast lib>] --user-map abs=sb [--apply]   # see docs/CLI.md
```

Exit codes: 0 ok, 1 failure, 2 configuration/usage error. In the container:
`docker compose exec soundbucket node dist/index.js backup list`.

### User management

The `user` and `setup-token` commands only need the database and do **not** take the process lock, so
they are safe to run next to the running server (SQLite WAL plus a busy timeout handle the second
writer). The database must already exist, i.e. the server has started once. Changes are audited with
actor `cli`.

```sh
# Docker Compose (prompts for the password without echo when stdin is a terminal)
docker compose exec soundbucket node dist/index.js user create alice --admin
printf '%s\n' "$PASSWORD" | docker compose exec -T soundbucket node dist/index.js user create bob --password-stdin
docker compose exec soundbucket node dist/index.js user reset-password bob     # prints a one-time link
docker compose exec soundbucket node dist/index.js user reset-totp bob
docker compose exec soundbucket node dist/index.js user list

# Kubernetes (-it for the password prompt; pipe + --password-stdin otherwise)
kubectl -n soundbucket exec -it deploy/soundbucket -- node dist/index.js user create alice --admin
printf '%s\n' "$PASSWORD" | kubectl -n soundbucket exec -i deploy/soundbucket -- node dist/index.js user create bob --password-stdin
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js user disable bob
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js setup-token
```

`user disable` refuses to disable the last active admin. `reset-password` prints
`$SB_PUBLIC_URL/reset/<token>` (or only the code, with a warning, when `SB_PUBLIC_URL` is unset).

## Endpoints

The full reference, with request and response shapes, access levels and error codes, is
[API.md](API.md). In short:

- Errors are always `{"error": {"code", "message"}}`. All `/api/*` responses send `Cache-Control: no-store`,
  except successful cover images (`/api/items/:id/cover`, `/api/requests/cover`).
- **Health and metrics:** `GET /healthz` (liveness), `GET /readyz`, `GET /metrics` (Prometheus text, optional bearer
  token) and `GET /api/version`. `/readyz` answers 503 only when a _required_ check fails (database writable,
  `ffprobe` available). If the media bucket is unreachable or backups are stale it answers 200 with
  `"status": "degraded"`, so a single-replica pod is not pulled from its Service during a bucket blip. Bucket CORS
  is not checked.
- **Public** (rate limited where noted): first admin setup, password login and the TOTP step, invite lookup and
  acceptance, and password-reset links.
- **Signed in** (a restricted `mfa_pending` session only reaches `/api/me`, `/api/auth/logout`, `/api/me/totp/*`):
  logout, your profile and password, two-factor enrolment and recovery codes, your sessions, the libraries you can
  reach, and the storage summary.
- **Music:** albums, artists, songs, the music search, streams and downloads, playlists, and play history.
  Album covers use `GET /api/items/:id/cover`, and `GET /api/home` now mixes albums into `recentlyAdded` and adds
  `shortcuts`. Music has no progress or resume position.
- **Podcasts:** shows and episodes, discovery and search, adding and managing feeds, follows, pinning, playback and the
  enclosure proxy, audio-only files, and episode progress. `GET /api/home` now mixes episodes into `continueListening`
  and adds `newEpisodes`.
- **Server admins only** (`/api/admin/...`, `403` for everyone else, including library admins): users, invites,
  libraries and their grants, and the audit log. Only server admins can grant library access. Creating a library
  checks (read-only) that its prefix holds at least one object and returns a warning, never a refusal, when it does
  not. Server admins can delete any library. Deleting one removes it from SoundBucket only: its rows go, its objects
  in the bucket are never touched.

Request log lines include the client IP (`ip`), the signed-in user's id (`user`) and a coarse device label such as
`iPhone Safari 26` (`device`). The raw User-Agent is not logged.

## Privacy notes

- **MusicBrainz and Cover Art Archive enrichment is off by default** (`SB_MUSICBRAINZ_ENABLED=false`) because it sends
  album titles, album artist names and MBIDs to third parties. It needs `SB_MUSICBRAINZ_CONTACT`. Read the
  [privacy statement](OPERATIONS.md#privacy-statement) before you turn it on.
- **Podcasts make outbound requests to addresses other people choose.** Every fetch goes through an SSRF-safe
  client: public addresses only, ports 80 and 443 only. `SB_PODCAST_ALLOW_HOSTS` is the only exception, and it is a
  security decision for a feed on your own network. See [The outbound address policy](OPERATIONS.md#the-outbound-address-policy)
  and the [podcast privacy statement](OPERATIONS.md#privacy-statement-1).
- **Google Drive:** server admins can see, scan and play every Drive library on this server, and whoever runs the
  server holds the key that protects users' Google credentials. Connect only to a server you trust.
- **When something fails, or music stops for a reason worth knowing, the app tells the server.** The error text, its
  stack trace, the page path (no query string), the app version and a few small facts (for example "album download,
  reason: network", or the repeat setting when music ends) are sent to your own SoundBucket server, signed in or
  not. File contents, tokens, cookies and full URLs are never sent, and the server removes any query string, bearer
  token or signed-URL parameter that slipped into the text. The report lands
  in the server log only (a `client error` line with the user id and a device label). It is not stored in the
  database and it goes nowhere else. See [Logs](OPERATIONS.md#logs).
- **Music keeps two items in the browser on the device, never on the server.** `sb.music.prefs` holds the repeat and
  shuffle setting. `sb.music.session.<userId>` holds the track that was playing, its position and the track list of
  the album or playlist it came from (titles and artists), so a cold start can bring it back paused. The session is
  ignored after 7 days, and it is removed when a book takes over playback, on sign-out and when the session expires.
  Playback reports carry no track titles.
