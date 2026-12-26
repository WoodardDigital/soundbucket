# SoundBucket operations guide

Running SoundBucket on one Docker host with Docker Compose: server, S3 storage, SQLite database, backups, health checks, metrics, accounts with sessions and 2FA, and library scanning for audiobooks (phase 2), sermons ([Sermons libraries](#sermons-libraries)) and music (phase 3). Music tag handling, the optional MusicBrainz enrichment and its privacy note are in [Music libraries](#music-libraries). Podcasts (phase 4a: feeds, outbound address policy, preserving episodes, retention, video episodes, privacy note) are in [Podcast libraries](#podcast-libraries).

- For Kubernetes, see [KUBERNETES.md](KUBERNETES.md).
- For the HTTP API, see [API.md](API.md).
- For the CLI, see [CLI.md](CLI.md).
- For the design, see [DESIGN.md](DESIGN.md).

Commands below assume you run them in the repository folder, next to `docker-compose.yml`.

## Requirements

- Docker with Compose v2 (`docker compose`). Rootless Podman works too. See the [Rootless Podman note](SETUP.md#rootless-podman-note).
- Local disk for `./data`. Never use NFS or SMB. SQLite needs reliable file locking.
- The `./data` folder must be writable by uid 1000. That is the `node` user inside the container.
- An S3-compatible bucket for media, and an access key that can read and write it. A second bucket for backups is recommended.
- Network access from the server to your S3 endpoint.
- A public hostname if users connect from outside your network. Use a reverse proxy or a Cloudflare Tunnel. See [Reverse proxy](#reverse-proxy).
- Run exactly one server instance. The database is SQLite, so there is one writer.

The image already contains `ffmpeg` and `ffprobe`. If you run without the container, you need Node 24 or newer and `ffprobe` on the host.

## Files

| Path | What it is |
| --- | --- |
| `docker-compose.yml` | The production example. It builds the image and reads `.env`. |
| `.env` | Your configuration and secrets. Copy it from `.env.example`. Keep it private. |
| `./data` | The SQLite database, lock file, temporary files and local backups. |

## First setup

```sh
cp .env.example .env
# Edit .env: set SB_SECRET_KEY, SB_PUBLIC_URL and the SB_S3_* values.
openssl rand -base64 48          # a value for SB_SECRET_KEY
mkdir -p data                    # must be writable by uid 1000
docker compose build
docker compose up -d
docker compose logs -f soundbucket
```

If your host user is not uid 1000, give the folder to uid 1000:

```sh
sudo chown -R 1000:1000 data
```

Then create the first admin. See [First run and the setup token](#first-run-and-the-setup-token).

## Configuration

All settings are environment variables. Compose reads them from `.env`.

Rules that apply to every variable:

- An empty value means "use the default". `FOO=` is the same as leaving it out.
- Booleans accept `true`, `false`, `1`, `0`, `yes` and `no`.
- If the configuration is invalid, the server exits with code `2` and lists every problem.
- To check the configuration without starting the server, run:

  ```sh
  docker compose run --rm soundbucket config check
  ```

  It prints the configuration with secrets replaced by `[redacted]`, then any warnings.

Exit codes for all CLI commands: `0` is success, `1` is a failure, `2` is a configuration or usage error.

Compose sets `SB_DATA_DIR: /data` in its `environment` block. That value overrides anything in `.env`, so you cannot move the data folder by editing `.env`.

### Server

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_DATA_DIR` | `/data` | Database, lock file, temporary files and local backups. Local disk only. |
| `SB_HOST` | `0.0.0.0` | Address to listen on. |
| `SB_PORT` | `8080` | Port to listen on. The compose health check assumes `8080`. See [Troubleshooting](#troubleshooting). |
| `SB_PUBLIC_URL` | **required** | The public address of the server, for example `https://sb.example.com`. When it is `https`, every response carries `Strict-Transport-Security: max-age=31536000` (no `includeSubDomains`, no `preload`). It builds invite and reset links, and it is used for the CSRF origin check. The trailing slash is removed. The server refuses to start without it. |
| `SB_LOG_LEVEL` | `info` | One of `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`. |
| `SB_LOG_PRETTY` | `false` | Readable log lines instead of JSON. Keep `false` in production. |
| `SB_ALLOW_SCHEMA_DOWNGRADE` | `false` | Start even when the database was migrated by a newer version. Unsupported; see [Rollback](#rollback-manual). |
| `SB_SHUTDOWN_DEADLINE_MS` | `25000` | Total time shutdown may take. Keep it below the stop grace period (Compose 30 s, Kubernetes 45 s). See [Startup and shutdown](#startup-and-shutdown). |
| `SB_ANDROID_CERT_SHA256` | empty | Signing-certificate fingerprints of the Android app, for App Links and the app's passkeys. See [Android App Links](#android-app-links). |

#### Android App Links

The native Android app (`com.woodarddigital.soundbucket`) opens this server's invite and password-reset links itself
when Android trusts it for the domain. Android checks `https://<your host>/.well-known/assetlinks.json`, which the
server serves only when `SB_ANDROID_CERT_SHA256` is set. Without it the file is `404` and the links open in the
browser.

- The value is one or more SHA-256 fingerprints of the certificates that sign the APK, comma-separated. Use the form
  `AA:BB:...:FF` (32 bytes) or plain hex, in any case. The server normalises them, and an invalid value stops the
  server at start.
- Get the fingerprint of a release APK with `apksigner verify --print-certs soundbucket-<version>.apk` (the
  `SHA-256 digest` line), or of the keystore with `keytool -list -v -keystore <file>`. Add a debug key's fingerprint
  only on a test server.
- Setting it also moves the Drive sign-in return for the app from `soundbucket://drive/connected` to the App Link
  `https://<your host>/app/drive/connected`. List every key whose builds connect Drive against this server (a debug
  build signed with an unlisted key would land in the browser instead of the app).
- The file is public, `application/json`, `Cache-Control: public, max-age=3600`, and holds no secret. Android reads it
  when the app is installed or updated, so after a change reinstall the app or run
  `adb shell pm verify-app-links --re-verify com.woodarddigital.soundbucket`.
- A proxy in front (Cloudflare, Nginx) must pass `/.well-known/assetlinks.json` through without redirects: Android
  refuses a redirected or non-200 answer.
- The same fingerprints let the app (Android 14+) use this server's passkeys: the file also grants
  `get_login_creds`, and the server accepts the app's `android:apk-key-hash:` origin for each listed key. Someone
  running the official APK against their own server must list the official release fingerprint. Google Password
  Manager checks the file from Google's servers, so app passkeys need a server reachable from the internet; the PWA
  in Chrome works without that.

### Auth

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_SECRET_KEY` | required | At least 32 characters. It encrypts TOTP secrets and keys the recovery code hashes. See [Secret key](#secret-key). |
| `SB_REQUIRE_TOTP` | `admins` | Who must use 2FA: `none`, `admins` or `all`. |
| `SB_PASSKEYS` | `auto` | `auto` or `off`. See [Passkeys](#passkeys). |
| `SB_SESSION_IDLE_DAYS` | `30` | Sessions expire after this many idle days. The timer resets on each use. Range 1 to 3650. |
| `SB_SESSION_MAX_DAYS` | `90` | Sessions end after this many days, whatever the activity. Range 1 to 3650. |
| `SB_INVITE_DEFAULT_HOURS` | `72` | How long an invite link is valid by default. Range 1 to 8760. |
| `SB_COOKIE_SECURE` | auto | `auto` means `true` when `SB_PUBLIC_URL` starts with `https:`. Set `true` or `false` to override. |
| `SB_AUDIT_RETENTION_DAYS` | `180` | Audit events older than this are deleted by the daily housekeeping job. |

### Media bucket

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_S3_ENDPOINT` | required | The S3 API URL, for example `https://s3.example.com`. Optional when `SB_S3_BUCKET` is a virtual-hosted address (see below). |
| `SB_S3_BUCKET` | required | The media bucket. May be a virtual-hosted address such as `media.us-east-1.objects.example.com`. |
| `SB_S3_ACCESS_KEY_ID` | required | Access key ID. |
| `SB_S3_SECRET_ACCESS_KEY` | required | Secret access key. |
| `SB_S3_REGION` | `us-east-1` | Region name. |
| `SB_S3_FORCE_PATH_STYLE` | `false` | Set `true` for MinIO and most self-hosted S3 servers. |
| `SB_S3_READ_ONLY` | `false` | Refuse every write to the media bucket. See [Read-only mode](#read-only-mode). |

#### Virtual-hosted bucket address

You can set `SB_S3_BUCKET` to the bucket's hostname, with or without `https://`, for example
`media.us-east-1.objects.example.com`. When `SB_S3_ENDPOINT` is not set, SoundBucket splits it:

- bucket: the first label (`media`).
- endpoint: `https://` plus everything after the first label (`https://us-east-1.objects.example.com`).
- region: the region label (`us-east-1`). An AWS-style `bucket.s3.<region>.amazonaws.com` gives that `<region>`.

Explicit settings always win. If `SB_S3_ENDPOINT` is set, `SB_S3_BUCKET` is used as written. If
`SB_S3_REGION` is set, it replaces the derived region. A value that is not a host with at least three
labels (for example `my.bucket`) is used as written and still needs `SB_S3_ENDPOINT`. SoundBucket logs one
startup warning that lists the values it derived.

### Library scanning and playback

Audiobook scanning, playback and downloads (phase 2). See [Scanning and covers](#scanning-and-covers).

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_SCAN_CRON` | `0 */6 * * *` | Scheduled scan of every book and music library, one library at a time. |
| `SB_SCAN_ON_START` | `true` | Run one incremental scan of every library after start. It is cheap when nothing changed, and it rebuilds a lost cover cache. |
| `SB_SCAN_PROBE_CONCURRENCY` | `3` | Parallel `ffprobe`/`ffmpeg` processes, 1 to 8. |
| `SB_PROBE_TIMEOUT_SECONDS` | `60` | Limit for one probe or cover extraction. The process is killed and the file is marked failed. |
| `SB_SCAN_MISSING_GRACE_HOURS` | `72` | A file missing from the bucket hides its book at once. It is purged from the database after this long. |
| `SB_SCAN_PURGE_HOLD_PERCENT` | `20` | A scan run that marks more than this percent of a library's files missing (and more than `SB_SCAN_PURGE_HOLD_MIN_FILES`) has its purge held for an admin. 1 to 100; 100 turns the hold off. |
| `SB_SCAN_PURGE_HOLD_MIN_FILES` | `50` | See above: small deletions are never held. |
| `SB_STREAM_URL_TTL_SECONDS` | `1800` | Lifetime of presigned stream URLs, 60 to 604800. |
| `SB_DOWNLOAD_MAX_PER_USER` | `2` | Concurrent `/download` streams per user, 1 to 8. More gives `429 too_many_downloads`. |
| `SB_DOWNLOAD_MAX_BG_PER_USER` | `6` | Separate cap, 1 to 16, for download requests marked `?bg=1` (Background Fetch in the PWA). |
| `SB_ART_DIR` | `<SB_DATA_DIR>/art` | Local cover cache. |
| `SB_FFPROBE_PATH`, `SB_FFMPEG_PATH` | `ffprobe`, `ffmpeg` | Binaries, resolved on `PATH`. The image installs ffmpeg. |
| `SB_AUDNEXUS_ENABLED` | `false` | Fill empty metadata from Audnexus (an outbound call to a third party). Needs an ASIN tag. |
| `SB_AUDNEXUS_URL`, `SB_AUDNEXUS_REGION` | `https://api.audnex.us`, `us` | Audnexus base URL and Audible region. |
| `SB_WEB_DIR` | `/app/web` in the image | Built web app. If missing, the server runs API-only and logs one info line. |
| `SB_DEV_NO_CACHE` | `false` | Development only. Serves every web file with `Cache-Control: no-store`, looks files up per request (a swapped `SB_WEB_DIR` needs no restart) and tells devices, through `GET /api/web-config`, to drop the app-shell cache, skip the update prompt and reload on a new build. Downloaded media is kept. Logs a startup warning. |

### Music and playlists

Music (phase 3). All the scan, probe, stream, download and art settings above apply to music libraries unchanged.
See [Music libraries](#music-libraries). The MusicBrainz limit of one request per second is fixed in the code.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_MUSICBRAINZ_ENABLED` | `false` | Turn on the optional MusicBrainz and Cover Art Archive enrichment. **Off by default** because it sends album and artist names to third parties. Read the [privacy statement](#privacy-statement) first. |
| `SB_MUSICBRAINZ_CONTACT` | empty | An email address or project URL for the `User-Agent` that MusicBrainz asks for. **Required when enrichment is on**: the server refuses to start without it. |
| `SB_MUSICBRAINZ_URL` | `https://musicbrainz.org/ws/2` | MusicBrainz API base URL. |
| `SB_COVERART_URL` | `https://coverartarchive.org` | Cover Art Archive base URL. |
| `SB_MUSICBRAINZ_CRON` | `*/10 * * * *` | How often an enrichment pass runs. |
| `SB_MUSICBRAINZ_BATCH` | `15` | Albums handled per pass, 1 to 100. |
| `SB_PLAY_MIN_SECONDS` | `30` | Listening time that counts as one play in the play history, 5 to 120. A track shorter than twice this counts at half its length. |
| `SB_PLAYLIST_MAX_PER_USER` | `200` | Playlists per user, 1 to 10000. More gives `409 playlist_limit`. |
| `SB_PLAYLIST_MAX_TRACKS` | `5000` | Tracks per playlist, 1 to 100000. More gives `409 playlist_full`. |
| `SB_LIKES_MAX` | `10000` | Liked songs per member, 100 to 100000 (phase 8). A like over the limit gives `409 likes_full`. |

Both enrichment URLs must be `https`, except for `localhost` or a loopback address (used by tests).

### Snippet sharing

A member can share a short clip of a song, podcast episode, audiobook or sermon as a link anyone can open (`/s/<token>`, no
account). The server cuts the clip itself with `ffmpeg` (AAC-LC 128 kbit/s stereo `.m4a`, tags and cover removed), so a link
never reaches the full file. A member can also share a whole playlist as one link (see
[Playlist links](#playlist-links) below). See [API.md](API.md#sharing-routessharests-routesshares-publicts).

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_SHARES_ENABLED` | `true` | `false`: no new links (`403 sharing_disabled`) and every public link answers "ended". Clients hide the Share button. |
| `SB_SHARE_MAX_MUSIC_SECONDS` | `60` | Longest clip of a track, 5 to 600. `600` lets a member share a whole song of up to 10 minutes. |
| `SB_SHARE_MAX_SPOKEN_SECONDS` | `300` | Longest clip of an episode, audiobook or sermon, 5 to 7200 (2 hours). The shortest clip is 5 seconds, fixed. |
| `SB_SHARE_TTL_DAYS` | `30` | How long a link works, 1 to 365. |
| `SB_SHARE_MAX_ACTIVE_PER_USER` | `100` | Active (not expired, not revoked) links per member, 1 to 10000. More gives `409 too_many_shares`. |
| `SB_SHARE_PLAYLIST_MAX_TRACKS` | `200` | Most songs in a shared playlist, 0 to 1000. A longer playlist gives `400 playlist_too_long` (it is never cut short). `0` turns playlist sharing off (`403 playlist_sharing_disabled`, clients hide "Share playlist") while clip sharing stays on. |
| `SB_SHARE_CACHE_MAX_MB` | `4096` | Budget of the clip folder in MB, 256 to 1048576. Over it, the least recently served clips are deleted (they are rebuilt on demand). See below. |
| `SB_SHARE_CACHE_IDLE_DAYS` | `7` | A clip nobody has played for this many days is deleted by the hourly job, 0 to 365. The link keeps working: the clip is cut again on the next play. `0` turns this off. |
| `SB_SHARES_DIR` | `<SB_DATA_DIR>/shares` | Where the clips are kept. |

- **The clips are a cache.** A missing clip is rebuilt on the first request, so the folder can be deleted at any time and
  is **not part of backups**. A clip is about 1 MB per minute, so a 2-hour clip is about 120 MB: with long caps, size the
  data volume for the links you expect. A clip is not cut when that would leave less than 1 GB free on the volume (the link
  shows as failed and is retried later). An hourly job deletes the clips of revoked and expired links
  and any file with no row, deletes rows 30 days after the link ended (a link whose first build failed, after a day), and
  removes leftover temporary files. A rebuild that fails later does not affect the link; it is retried on the next public
  request (permanent causes never, others with a back-off from 1 minute to 1 hour), and a clip finished after its link was
  revoked is deleted at once.
- **The cache budget.** `SB_SHARE_CACHE_MAX_MB` (default 4096) bounds the clip folder. Without it a member could fill it:
  with 600-second caps, 200-song playlists and 100 active links, the worst case is about 190 GB (about 10 MB a song, 2 GB a
  link, 200 GB for 100 links). Recency is each file's **atime**, which the server sets explicitly every time a clip is
  served (mtime is kept, the ETag uses it), so it does not depend on mount options. The hourly job, and each build just before
  it writes (when the new clip would take the folder over budget), delete the least recently used clips first. A clip written
  or served in the last 5 minutes is never evicted, so a just-built clip is there for the request that waits for it and a clip
  being served is safe; under a burst the folder may briefly exceed the budget. Evicted clips are cut again on demand.
- **Seeing and clearing the cache (admins).** Admin, Shares starts with a line such as "Cached audio: 1.2 GB of 4.3 GB ·
  clips not played for 7 days are removed" (the idle part is left out when `SB_SHARE_CACHE_IDLE_DAYS` is `0`), and each link
  shows the size of its audio when there is some. **Clear cache** deletes the audio of every link, and **Clear audio** on a
  row that of one link; both ask first. Nothing else changes: links are not revoked and keep working, and the audio is cut again the next
  time someone plays them (a clip takes a few seconds, a long one more). A file played or written in the last 5 minutes, or
  being built right now, is kept and counted as skipped; temporary files of builds in progress are never touched. The same
  is available as `GET /api/admin/shares/cache` (totals and a per-link list, largest first, at most 500) and
  `POST /api/admin/shares/cache/clear`, and to an admin's AI assistant over MCP as `admin_list_shares`,
  `admin_share_cache`, `admin_clear_share_cache` and `admin_revoke_share`. Each clear is audited (`share.cache_clear`). To
  free space on the server itself, deleting the folder works too, but with the server running the Clear cache button is
  safer.
- **Who can open a link.** Anyone who has it, until it expires or is revoked. A link stops working at once, whatever its
  expiry, when the sharer is disabled or loses access to the library, when the item is removed, and when sharing is switched
  off. The public page never shows who shared it, the library name or anything else on the server. Admins can list and revoke
  everyone's links (Admin, `GET /api/admin/shares`).
- **How the clip is cut.** `ffmpeg` gets the same care as scanning: a pinned demuxer, a protocol whitelist, no shell, a
  timeout (120 seconds, or a sixth of the clip's length when that is longer: 20 minutes for a 2-hour clip) and only an input this server chose: the store's own read URL, or a file it wrote itself. A podcast
  episode that is not stored is downloaded through the same guarded fetch as every podcast download (address policy,
  `SB_PODCAST_MAX_EPISODE_MB`, a free-space check) into a private folder under `<SB_DATA_DIR>/tmp/shares`, cut, and deleted;
  `ffmpeg` is never given a publisher URL, and nothing is fetched when `SB_PODCASTS_ENABLED=false`. At most two clips are cut at
  once and twenty wait (`503 share_busy` beyond that); only one enclosure download runs at a time, so a slot is always
  free for clips from stored files. A stored copy that is a video (`.mp4`, `.m4v`) is cut like any other (its sound only).
- **Public limits.** The public routes share one per-address limit of 120 requests a minute, apart from the invite
  limit. Behind a proxy or Cloudflare, set `SB_TRUSTED_PROXIES` and `SB_CLIENT_IP_HEADER` so it sees the real address, and
  leave `/s/*` cacheable only as the responses say (the audio is `private, no-store`).
- **Metrics:** `sb_shares_created_total`, `sb_share_plays_total`, `sb_share_clip_builds_total{result}`
  (`ok`, `source_unavailable`, `unsupported_audio`, `too_large`, `build_failed`, `busy`). A playlist link counts as one in
  `sb_shares_created_total`; each song cut counts in `sb_share_clip_builds_total`.

#### Playlist links

A member can share a whole playlist (manual, smart or Liked Songs) as one link. Anyone with it sees the track list on a public
page and plays every song, in order, with no account.

- **A snapshot.** The link holds the playlist as it was when shared (its name and its songs in order). Editing or deleting
  the playlist later does not change the link; the member shares again to update. Songs the sharer cannot reach at that
  moment are left out.
- **Each song plays up to the music cap** (`SB_SHARE_MAX_MUSIC_SECONDS`, fixed when the link is made). With the default 60 a
  playlist link is a sequence of 60-second previews; with `600` songs up to 10 minutes play whole (no fades when the clip is
  the whole song). A longer song is cut at the cap, from its start, with a fade out.
- **Cut on first play.** Creating the link cuts nothing. Each song is cut on its first public request into
  `<SB_SHARES_DIR>/<shareId>.<n>.m4a` (a cache like the single clips; `n` is the song's position), one build per song, through
  the same queue (two at a time, twenty waiting) and the same free-space guard. A 200-song playlist at the 10-minute cap can
  therefore grow to about 2 GB of cache over time (about 1 MB per minute), up to the `SB_SHARE_CACHE_MAX_MB` budget; size
  the data volume accordingly or lower `SB_SHARE_MAX_MUSIC_SECONDS` or `SB_SHARE_PLAYLIST_MAX_TRACKS`. The hourly job deletes these files when the link is
  revoked or expired, and any file whose link is gone. It also deletes the files of songs that are no longer available (and
  all of a link's files when its sharer is disabled or playlist sharing is off).
- **Anonymous cutting is capped.** Opening a song of a playlist link starts a cut. At most 2 songs of one link and 6 songs of all
  playlist links are cut at a time (the queue holds 2 running and 20 waiting), so visitors cannot starve member creates or
  clip rebuilds; beyond that a request gets `503 share_preparing` and the page's script retries a started song once.
- **Access is checked on every request, per song.** The sharer must still be enabled and still a listener of that song's
  library, and the song must still be visible. A song that fails this answers `404 track_unavailable` (even if its clip is cached) and shows as
  "Unavailable song" on the page, with no title or artist; the rest of the playlist keeps working. The link ends (the "ended" page) when it expires or is
  revoked, sharing or playlist sharing is switched off, the sharer is disabled, or no song is left.
- **Counts as one link** toward `SB_SHARE_MAX_ACTIVE_PER_USER` and the 20-an-hour create limit. Revoking works as for a clip
  link (the sharer, or an admin under Admin, Shares).
- **The public page** of a clip or playlist link carries one small inline script (shows "Getting the audio ready…" while a started
  player waits for sound, pauses the other players, plays the next song, marks the playing row; no network, no storage). The page's `Content-Security-Policy` allows it by the hash of its exact text; there is no
  `unsafe-inline` and no external script. The page works with the script blocked. If a proxy or CDN rewrites HTML or
  adds its own script, make sure it leaves `/s/*` bodies alone, or the hash no longer matches and the script is dropped.

### Podcasts

Podcast libraries (phase 4a). The server polls RSS feeds, plays episodes from the publisher or from a copy in
the bucket, and makes outbound requests to publishers. See [Podcast libraries](#podcast-libraries). `SB_S3_READ_ONLY`,
`SB_FFMPEG_PATH`, `SB_FFPROBE_PATH`, `SB_STREAM_URL_TTL_SECONDS`, `SB_DOWNLOAD_MAX_PER_USER`,
`SB_DOWNLOAD_MAX_BG_PER_USER` and `SB_ART_DIR` apply to podcasts unchanged.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_PODCASTS_ENABLED` | `true` | `false` turns off polling, discovery, the enclosure proxy, preserving and audio extraction. Management routes answer `503 podcasts_disabled`. Reading existing data and playing from a stored copy or a direct URL still work. With no feeds, the server makes no outbound request at all. |
| `SB_PODCAST_POLL_CRON` | `*/10 * * * *` | When a poll pass runs. A pass polls only the feeds that are due, so a restart does not hammer publishers. |
| `SB_PODCAST_POLL_MINUTES` | `60` | Default time between polls of one feed, 15 to 1440. A feed's `<ttl>` can raise it, never lower it. A manager can set it per show. |
| `SB_PODCAST_POLL_BATCH` | `20` | Feeds per pass, 1 to 200. |
| `SB_PODCAST_POLL_CONCURRENCY` | `2` | Feeds fetched at once, 1 to 4. At most one request per publisher host at a time. |
| `SB_PODCAST_MAX_FEED_MB` | `5` | Largest feed (after decompression), 1 to 20. |
| `SB_PODCAST_MAX_FEED_ELEMENTS` | `400000` | A feed with more XML elements than this fails to refresh (`not_a_feed`), 1000 to 2000000. Parsing blocks the server while it runs. The default is generous on purpose: it will be lowered in a later release, once the `sb_podcast_feed_elements` histogram shows real feed sizes. |
| `SB_PODCAST_MAX_EPISODES_PER_FEED` | `5000` | The newest episodes are kept when a feed is larger, 50 to 20000. |
| `SB_PODCAST_MAX_EPISODE_MB` | `1024` | Largest episode for a preserve download or an audio extraction, 16 to 8192. |
| `SB_PODCAST_PRESERVE_CONCURRENCY` | `1` | Episodes copied to the bucket at once, 1 to 3. |
| `SB_PODCAST_RETENTION_GRACE_HOURS` | `24` | Time between "expired" and the bucket delete, 0 to 720. |
| `SB_PODCAST_BACKFILL_MAX` | `200` | Largest "also keep the newest N existing episodes" a request may ask for. |
| `SB_PODCAST_PROXY_ALL` | `false` | Play every episode through the server instead of from the publisher. |
| `SB_PODCAST_PROXY_MAX_PER_USER` | `2` | Concurrent proxy playback streams per user, 1 to 16. More gives `429 too_many_downloads`. Downloads use the phase 2 caps. |
| `SB_PODCAST_ALLOW_HOSTS` | empty | Host names, IPs, `host:port` entries or CIDRs, comma separated, exempt from the address and port rules. An IP or CIDR entry without a port allows ports 80 and 443 only; write `ip:*` for every port. For a feed on your own network. Environment only, never settable through the API. See [The outbound address policy](#the-outbound-address-policy). |
| `SB_YT_AUTO_UPDATE` | `false` | `true` makes the server update its own yt-dlp daily, and also (at most every 6 hours) after `SB_YT_BREAK_THRESHOLD` downloads in a row fail as "extractor broken". Off by default so the yt-dlp pinned in the image is the one that runs: after such failures the backend only shows as degraded until an admin presses "Update now". The admin "Update now" button still works; either way the download is checked only against the SHA2-256SUMS file published with the same release (an integrity check, not a signature). |
| `SB_WORKER_ALLOW_IPS` | empty | IPs or CIDRs, comma separated, that may call `/api/worker/*` (the remote fetch worker). Empty means any address. Other clients get `403` before any token is checked. The client address is the one the server already trusts (`SB_TRUSTED_PROXIES`, `SB_CLIENT_IP_HEADER`). An entry that does not parse stops the server at startup. |
| `SB_PODCAST_SEARCH_ENABLED` | `true` | `false` turns off discovery (the directory search when adding a show). |
| `SB_PODCAST_SEARCH_URL` | `https://itunes.apple.com/search` | The directory search endpoint. Must be `https` unless its host is on the allow-list. |
| `SB_PODCAST_SEARCH_COUNTRY` | `US` | Two-letter country code sent with each search. |
| `SB_PODCAST_CACHE_MB` | `2048` | Size cap of the audio cache under `<SB_DATA_DIR>/podcast-cache`, 64 to 102400. |
| `SB_PODCAST_EXTRACT_TIMEOUT_SECONDS` | `600` | Limit for one audio extraction, 30 to 7200. The process is killed on expiry. |

Fixed values, not settings: feed fetch timeout 30 seconds, connect timeout 10 seconds, idle socket timeout 30 seconds, at most
5 redirects, a 30 day "unplayed" window, and an unplayed list cap of 50.

A host name, IP or CIDR in `SB_PODCAST_ALLOW_HOSTS` that does not parse stops the server at startup (exit 2). A non-empty list
adds a startup warning that names it.

### Backups

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_BACKUP_TARGET` | `s3` | `s3` or `local`. |
| `SB_BACKUP_S3_BUCKET` | the media bucket | Bucket for backups. Same endpoint and keys unless you set the connection below. A separate bucket is recommended. |
| `SB_BACKUP_S3_PREFIX` | `_system/backups/` | Key prefix for backup objects. |
| `SB_BACKUP_S3_ENDPOINT` | the media endpoint | Endpoint for backups. Needs the two keys below: with an endpoint and no keys the server refuses to start, so the media keys are never sent elsewhere. |
| `SB_BACKUP_S3_REGION` | the media region | Region for the backup connection. |
| `SB_BACKUP_S3_FORCE_PATH_STYLE` | the media value | Path-style addressing for the backup connection. |
| `SB_BACKUP_S3_ACCESS_KEY_ID` | the media key | Key for backups. Set it together with the secret, or not at all. |
| `SB_BACKUP_S3_SECRET_ACCESS_KEY` | the media secret | Secret for backups. Never logged. |

**Separate backup credentials.** If you set the key pair, backups use their own S3 client. That
covers scheduled backups, verify, pruning, `soundbucket backup ...`, `soundbucket restore`,
`SB_AUTO_RESTORE` and the backup-age metrics. `SB_S3_READ_ONLY` protects the media bucket only and does
not apply to this client, so a read-only media key can sit beside a writable backup key. The backup client
can write and delete only under `SB_BACKUP_S3_PREFIX` in the backup bucket, and the media client can never
write there. Without the key pair nothing changes: backups use the media connection. Example for the
cluster:

```sh
SB_S3_READ_ONLY=true
SB_BACKUP_S3_BUCKET=my-backups
SB_BACKUP_S3_ENDPOINT=https://us-east-2.objects.example.com
SB_BACKUP_S3_FORCE_PATH_STYLE=true
SB_BACKUP_S3_PREFIX=soundbucket/backups/
SB_BACKUP_S3_ACCESS_KEY_ID=...        # in the Secret, not the ConfigMap
SB_BACKUP_S3_SECRET_ACCESS_KEY=...
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_BACKUP_LOCAL_DIR` | `<SB_DATA_DIR>/backups` | Folder for local backups. |
| `SB_BACKUP_CRON` | `0 3,15 * * *` | When backups run. The default is every 12 hours, at 03:00 and 15:00. |
| `SB_BACKUP_VERIFY_CRON` | `30 4 * * 0` | When the newest backup is verified. The default is Sunday at 04:30. |
| `SB_BACKUP_KEEP_RECENT` | `14` | Always keep this many newest backups. Minimum 1. |
| `SB_BACKUP_KEEP_WEEKLY` | `8` | Keep the newest backup from each of this many ISO weeks. |
| `SB_BACKUP_KEEP_MONTHLY` | `6` | Keep the newest backup from each of this many UTC months. |
| `SB_BACKUP_MAX_AGE_HOURS` | `24` | At startup, make a backup if the newest one is older than this. `0` turns this off. |
| `SB_AUTO_RESTORE` | `false` | If the database file is missing at startup, restore the newest valid backup. See [Restore](#restore-runbook). |

### Proxy and metrics

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_TRUSTED_PROXIES` | empty | Comma-separated IP addresses or CIDR ranges of your reverse proxy. The names `loopback`, `linklocal` and `uniquelocal` also work. Only these peers are trusted to report the client IP. |
| `SB_CLIENT_IP_HEADER` | empty | A header that carries the real client IP, such as `cf-connecting-ip`. It is read only when the connecting peer is in `SB_TRUSTED_PROXIES`. The value `x-forwarded-for` is special: with two or more entries the server takes the second-to-last, with one entry it takes that entry (entries are trimmed, empty ones ignored). If that entry is not a valid IP, the peer address is used. This is the rule for Cloudflare -> Traefik, where Traefik rewrites the header; do not use `cf-connecting-ip` there, because a caller who bypasses Cloudflare can forge it. |
| `SB_METRICS_TOKEN` | empty | If set, `GET /metrics` needs `Authorization: Bearer <token>`. The same bearer also unlocks the full `/readyz` report. |

### Connecting AI assistants (MCP, phase 9)

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_MCP` | `off` | `on` turns on SoundBucket's OAuth server (`/.well-known/oauth-*`, `/oauth/*`, the consent API) and the `/mcp` endpoint. Off, every one of those is a plain `404`. `SB_PUBLIC_URL` must be `https` (or `http://localhost`) when this is `on`; the server refuses to start otherwise. |
| `SB_MCP_ADMIN` | `on` | `on` offers both admin scopes. `read` offers only `admin:read`: `admin:write` and every admin write tool are hidden server-wide (not offered at `/oauth/authorize`, not granted, not listed, and live tokens lose `admin:write` at once). `off` hides both admin scopes and all admin tools the same way. Admin scopes are never pre-ticked on the consent screen, and a connection that holds `admin:write` cannot add a podcast by raw feed URL (`follow_podcast` with `feedUrl`). |

Connected apps follow the session lifetime settings: access tokens last 1 hour, refresh tokens rotate on every use,
end after `SB_SESSION_IDLE_DAYS` without use and `SB_SESSION_MAX_DAYS` in total. A member sees and removes their
connections in the app (9c) or with `DELETE /api/me/connections/:id`; admins see everyone's. Disabling a user, a
password reset, an admin "end all sessions" and a TOTP reset also end every connection. **A member changing their own
password does not**, the same as their other devices: disconnect the app from Connected apps. Pending authorization
requests and the registration rate limit live in memory and reset on restart.

#### Turning it on and connecting Claude

1. Set `SB_MCP=on` (and a public `https` `SB_PUBLIC_URL`), restart. The endpoint is `<SB_PUBLIC_URL>/mcp`.
   Check it: `curl -i -X POST <SB_PUBLIC_URL>/mcp` answers `401` with a `WWW-Authenticate` header that points to
   `/.well-known/oauth-protected-resource`.
2. **Claude.ai or the Claude apps:** Settings, Connectors, *Add custom connector*, and paste
   `<SB_PUBLIC_URL>/mcp`. Claude opens SoundBucket's consent screen (the PWA page ships in 9c; until then the
   authorize redirect lands on `/connect/authorize`, which the PWA does not render yet). Sign in, tick the
   scopes, allow.
3. **Claude Code:** `claude mcp add --transport http soundbucket <SB_PUBLIC_URL>/mcp`, then `/mcp` inside Claude
   Code to sign in.
4. Admin scopes (`admin:read`, `admin:write`) are offered only to administrators, need a fresh two-factor code on
   the consent screen, and are re-checked on every call: demoting the account or `SB_MCP_ADMIN=off` removes the
   tools at once (`read` removes only the write tools). Demoting an admin also strips admin scopes from all their
   connections for good: after a re-promotion they must approve the app again. Revoke a connection under Connected apps (9c) or `DELETE /api/me/connections/:id`.

The endpoint is stateless and answers with plain JSON, so it needs no sticky sessions and no special proxy
settings: Cloudflare and Traefik see ordinary POST requests. `GET /mcp` is `405` by design.

Known limits:

- No audio over MCP. The assistant manages the library; playback stays in the app.
- The assistant sees track titles and other library text, and the client decides whether to ask the member before
  a write tool runs. SoundBucket bounds the damage with scopes, reversible admin actions (nothing is ever deleted:
  no playlist, user, library, invite, grant or upload; the one exception is an admin revoking a share link, which needs the
  link's title as confirmation) and the audit log (`mcp.write`, `mcp.admin_read` and the
  usual actions, each with `via: "mcp"`, the connection id and the client name).
- Each connection may make 120 tool calls and 30 writes a minute; the counters are in memory and reset on restart.
  So do pending authorization requests.
- A member changing their own password signs out their other devices and disconnects every connected app (they must
  reconnect). The device the change was made from stays signed in.
- New accounts created by an assistant get a single-use set-password link valid for 7 days. The link is returned
  to the assistant, so treat that chat like any place you would paste a password-reset link.
- The tools only see what the member's account sees: a library grant that is removed disappears from the tools on
  the next call.
- The Prometheus metrics are `soundbucket_mcp_tool_calls_total{tool,result}` and
  `soundbucket_mcp_tool_duration_seconds{tool}`.

### Warnings the server prints

The server logs these warnings at startup. They do not stop it.

- `SB_S3_READ_ONLY=true` and the backup bucket is the media bucket (with no separate backup key). Backups fall back to local storage.
- `SB_BACKUP_S3_REGION` or `SB_BACKUP_S3_FORCE_PATH_STYLE` is set without the backup key pair. They are ignored.
- Backups are stored only on local disk. They do not survive loss of this host.
- `SB_SESSION_MAX_DAYS` is shorter than `SB_SESSION_IDLE_DAYS`. Sessions end at the absolute limit.
- `SB_CLIENT_IP_HEADER` is set but `SB_TRUSTED_PROXIES` is empty. The header is ignored.
- `SB_PODCAST_ALLOW_HOSTS` is not empty. The warning lists the entries, which are exempt from the podcast address and port rules.

### Secret key

`SB_SECRET_KEY` must be at least 32 characters. Generate one with:

```sh
openssl rand -base64 48
```

Keep these rules:

- Put the key in `.env` or in your secret store. Never put it in the data folder.
- Restore backups on a new host with the **same** key. Then 2FA keeps working.
- Keep a copy of the key somewhere safe, apart from your backups.
- If the key is lost or changed, passwords still work. TOTP codes and recovery codes stop working. The log shows `TOTP secret cannot be decrypted`. Each affected user needs a 2FA reset. An admin can do this:

  ```sh
  docker compose exec soundbucket node dist/index.js user reset-totp <username>
  ```

- If the key is changed, **every stored Google Drive credential** also stops opening. Each becomes `needs_reconnect` (detail `secret_key_changed`) and its owner reconnects. The server starts normally. There is no re-encrypt tool. See [Google Drive libraries](#google-drive-libraries).

### Read-only mode

With `SB_S3_READ_ONLY=true`, the S3 client refuses every write to the media bucket and allows only read commands. Use it to point SoundBucket at a bucket you must not change. SoundBucket never changes bucket CORS.

Music works read-only: the scan, tag probing, cover extraction, streaming and downloads only use `ListObjectsV2`, `GetObject` and presigned GET URLs. SoundBucket never writes tags, uploads art, creates `_system/art/` objects or moves files in a music library.

Podcasts work read-only in stream mode: adding a feed, polling, covers, playback, the enclosure proxy and the audio cache make no bucket request at all. Keeping episodes in the bucket (`preserve`, pinning, "clear") is refused with `409 bucket_read_only`. See [Storage modes](#storage-modes).

Keep the media bucket read-only and let members upload into a separate bucket with its own key: set `SB_S3_READ_ONLY=true`, `SB_USER_LIBRARY_BUCKET=<other bucket>` and `SB_UPLOADS_S3_ACCESS_KEY_ID`/`SB_UPLOADS_S3_SECRET_ACCESS_KEY`. User libraries and uploads then work in that bucket only; libraries in the media bucket still refuse uploads, and the upload janitor never touches a read-only bucket. Podcast "keep a copy" stays on the media bucket and stays refused.

Read-only mode applies to the media bucket only. Backups still go to `SB_BACKUP_S3_BUCKET`, unless that is the media bucket and no separate backup key is set: then backups fall back to local storage. With `SB_BACKUP_S3_ACCESS_KEY_ID` and `SB_BACKUP_S3_SECRET_ACCESS_KEY` set, backups use their own client and go to S3 even then.

## First run and the setup token

On a fresh database with no users, the server logs a one-time setup token. It is logged at `warn` level on every start until setup is done. Each start replaces the old token.

1. Start the stack.
2. Find the token:

   ```sh
   docker compose logs soundbucket | grep FIRST-RUN
   ```

3. Create the first admin. Use one of these three ways.

   **Option A: HTTP.** Use the token from the log. The password must be 12 to 256 characters.

   ```sh
   curl -X POST https://sb.example.com/api/setup \
     -H 'content-type: application/json' \
     -d '{"token":"<token from the log>","username":"admin","password":"at least 12 characters"}'
   ```

   This creates the admin and returns a session cookie.

   **Option B: the CLI.** In a terminal, the command asks for the password without showing it:

   ```sh
   docker compose exec soundbucket node dist/index.js user create alice --admin
   ```

   Without a terminal, pipe the password in:

   ```sh
   printf '%s\n' "$PASSWORD" | docker compose exec -T soundbucket node dist/index.js user create alice --admin --password-stdin
   ```

   **Option C: a fresh token.** This prints a new token and replaces the old one, including the one in the log:

   ```sh
   docker compose exec soundbucket node dist/index.js setup-token
   ```

Setup answers:

- `409 setup_complete` once any user exists.
- `403 invalid_setup_token` for a wrong or replaced token.

Notes:

- `SB_PUBLIC_URL` is required, so invite and reset links are always built from it.
- By default (`SB_REQUIRE_TOTP=admins`), an admin without 2FA gets a restricted session. It can only turn on 2FA until they enrol. Enrolment gives 10 one-time recovery codes. Store them safely.

### Passkeys

Members can add passkeys (a phone or computer's screen lock, a password manager such as 1Password, or a security
key) in Account & security and sign in with them without a username or password. Every passkey checks a PIN,
fingerprint or face. Passwords, 2FA and recovery codes keep working.

- **Where they work.** Only at the host of `SB_PUBLIC_URL`, and only when it is `https://` with a domain name (or
  `http://localhost` for development). On plain http or an IP address they are off; at start-up the log says
  `passkeys: off (<reason>)`, and admins see the reason in Account & security. Reasons: `off` (`SB_PASSKEYS=off`),
  `public_url_not_https`, `public_url_is_ip`, `no_public_url`. A second name for the same server (a tailnet name)
  shows no passkey button. Cloudflare in front changes nothing.
- **Changing the public host name.** A passkey belongs to the host name it was made for. After a change of host name
  (scheme, port or path do not matter), the old ones stop working: they are listed as made for the old host and can
  only be removed; nothing is deleted. Changing back makes them work again. Start-up logs one warning with the
  count of such passkeys.
- **2FA policy.** A passkey sign-in replaces the password and the 2FA code. `SB_REQUIRE_TOTP` still requires 2FA
  enrolment, because password sign-in stays possible.
- **Admin resets do not remove passkeys.** A password-reset link and a 2FA reset leave the user's passkeys alone.
  If an account may be compromised: reset the password, reset 2FA, remove all passkeys (admin page, or
  `user remove-passkey <name> --all`), and revoke sessions.
- **Backups.** Passkeys are in the database, so backups carry them. Their public keys are not secrets and do not
  depend on `SB_SECRET_KEY`. After restoring an older backup, passkeys added since are gone from the server (the
  device still offers them; sign-in fails) and members add them again.
- **Logs and audit.** `passkey.add`, `passkey.rename`, `passkey.remove`, `passkey.counter_regression` (a passkey
  whose signature counter went backwards, which can mean a copied security key; the sign-in is refused and the
  passkey kept, so check with the member). Sign-ins are `login.ok` / `login.fail` with `method: "passkey"`. No
  credential ids, keys or challenges are logged.

## Backups

Backups copy the SQLite database, the only state outside the media bucket. Media files are not copied.

### Schedule

| When | What runs | Setting |
| --- | --- | --- |
| 03:00 and 15:00 | A backup | `SB_BACKUP_CRON` |
| 60 seconds after start, if the newest backup is older than the limit | A catch-up backup | `SB_BACKUP_MAX_AGE_HOURS` |
| Sunday 04:30 | Verify the newest backup | `SB_BACKUP_VERIFY_CRON` |
| 04:40 every day, and at every start | Housekeeping: delete expired sessions, challenges, invites, reset links and old audit events | fixed; audit age is `SB_AUDIT_RETENTION_DAYS` |
| Before a migration | A pre-migration snapshot | automatic, see [Upgrades](#upgrades) |

Schedules use the server's local time. Container images usually run in UTC unless you set `TZ`.

A backup run never overlaps another one. If a backup is already running, the new request waits for it.

### How a backup is made

1. The server writes a consistent copy of the database with SQLite's online backup, in the temporary folder. The copy runs in steps and yields to requests between them.
2. A worker thread checks the copy (full `integrity_check`, `foreign_key_check`, table counts), so the server keeps answering requests. If the check fails, the backup stops.
3. It compresses the copy with zstd and computes a SHA-256.
4. It uploads the file as `soundbucket-<UTC time>.sqlite.zst`. The metadata holds the SHA-256, the app version and the migration count.
5. It reads the uploaded object back and checks the size and SHA-256.
6. It records the run in the `backup_runs` table and updates the metrics.
7. It compares the table counts with the last healthy backup (kept in `backup-counts.json` next to the backups). If `play_history`, `progress`, `track_likes`, `playlist_tracks`, `items`, `tracks` or `users` lost more than 20% (and more than 100 rows), it logs an error, counts it in `sb_backup_shrink_total{table}` and skips step 8 for that run, so the older backups survive. After 14 held runs (about a week) the smaller counts become the baseline.
8. It deletes backups that the retention policy no longer keeps.

If any step fails, the server logs the error and counts it in `sb_backup_failures_total`.

### Integrity checks

- The snapshot is checked before upload.
- The upload is checked against its size and SHA-256.
- A verify downloads the backup, checks the size and SHA-256, decompresses it, and runs an integrity check.
- A failed verify is logged. It also sets `sb_backup_last_verify_ok` to `0`, and `/readyz` reports it.

### Restore test

The weekly verify is the restore test for the newest backup. It proves the file downloads, matches its checksum, and opens as a valid database. It does not start the server on that file.

Run a full drill once after setup and after any big change. This one restores into a scratch folder and leaves your live database alone:

```sh
mkdir -p drill
docker compose run --rm -e SB_DATA_DIR=/drill -v "$PWD/drill:/drill" soundbucket restore
docker compose run --rm -e SB_DATA_DIR=/drill -v "$PWD/drill:/drill" soundbucket user list
rm -rf drill
```

The `user list` step shows that the restored database has the expected users. The `drill` folder must also be writable by uid 1000.

### Retention

Retention keeps a set of backups, not just the last few:

| Rule | Default | What it keeps |
| --- | --- | --- |
| Recent | 14 | The newest 14 backups. At the default schedule, that covers about 7 days. |
| Weekly | 8 | The newest backup from each of the last 8 ISO weeks. |
| Monthly | 6 | The newest backup from each of the last 6 UTC months. |

The newest backup is always kept. Pruning runs after each successful backup. You can also run it by hand:

```sh
docker compose exec soundbucket node dist/index.js backup prune
```

### Where backups go

- **S3 (default).** Backups go to `SB_BACKUP_S3_BUCKET` under `SB_BACKUP_S3_PREFIX`. Use a separate bucket, so a mistake in the media bucket cannot remove your backups.
- **Local.** Set `SB_BACKUP_TARGET=local`. Backups go to `SB_BACKUP_LOCAL_DIR`, which is `./data/backups` by default. They are on the same disk as the database. They do not protect you from losing this host.

### Backup commands

The commands below use `docker compose exec` against the running server. `backup list`, `backup verify` and `backup prune` also work when the server is stopped.

```sh
docker compose exec soundbucket node dist/index.js backup list
docker compose exec soundbucket node dist/index.js backup create
docker compose exec soundbucket node dist/index.js backup verify
docker compose exec soundbucket node dist/index.js backup verify soundbucket-2026-11-08T03-00-12-345Z.sqlite.zst
docker compose exec soundbucket node dist/index.js backup prune
```

- `backup create` needs an existing database. It works while the server runs.
- `backup verify` with no name checks the newest backup.

## Restore runbook

Read the whole runbook first. A restore replaces the live database. It is safe in two ways: the restore command takes the same lock as the server, so it refuses to run while the server is up, and it never deletes the old database, only moves it aside.

### A. Restore on the same host

Use this when the database is damaged, or you need to go back to an earlier backup.

1. List the backups and pick one:

   ```sh
   docker compose exec soundbucket node dist/index.js backup list
   ```

2. Stop the server:

   ```sh
   docker compose stop soundbucket
   ```

3. Restore. Without `--name`, the newest valid backup is used. Unusable backups are skipped.

   ```sh
   docker compose run --rm soundbucket restore --force
   # or, for a specific backup:
   docker compose run --rm soundbucket restore --name soundbucket-2026-11-08T03-00-12-345Z.sqlite.zst --force
   ```

   `--force` is needed only when a database already exists. The old files are moved to `data/soundbucket.db.pre-restore-<timestamp>`, with the `-wal` and `-shm` files next to them. Nothing is deleted. Delete them yourself later, when you are sure.

4. Start the server:

   ```sh
   docker compose start soundbucket
   ```

5. Check it:

   ```sh
   curl -s http://localhost:8080/readyz
   docker compose logs --tail 50 soundbucket
   ```

   The `db` check should say `ok: true`.

If the restore fails part way, the old database is put back.

### B. Rebuild on a new host, or after losing the disk

Use this when `./data` is gone or empty. The server restores the newest valid backup on its own.

1. Install Docker. Get the source, and build the image with `docker compose build`.
2. Copy your `.env`. It must have the **same** `SB_SECRET_KEY` and the same `SB_S3_*` and `SB_BACKUP_*` values as before.
3. Add `SB_AUTO_RESTORE=true` to `.env`.
4. Create an empty `data` folder that uid 1000 can write to. Then start:

   ```sh
   mkdir -p data
   docker compose up -d
   docker compose logs -f soundbucket
   ```

5. Read the startup log:

   - `auto-restore: database restored` means it worked. The log names the backup that was used.
   - `auto-restore: no backups found; fresh start` means the bucket has no backups. Check `SB_S3_BUCKET`, `SB_BACKUP_S3_BUCKET` and `SB_BACKUP_S3_PREFIX`. If the bucket really is empty, you start with no data.
   - Backups exist, but none passes verification. The server refuses to start and exits. The container will keep restarting, so stop it:

     ```sh
     docker compose stop soundbucket
     docker compose run --rm soundbucket backup list
     docker compose run --rm soundbucket backup verify <name>
     ```

     Find a backup that verifies, then use method C.

6. Check the server and the users:

   ```sh
   curl -s http://localhost:8080/readyz
   docker compose exec soundbucket node dist/index.js user list
   ```

7. Set `SB_AUTO_RESTORE=false` after recovery. Auto-restore acts only when the database file is missing. If you leave it `true`, a database you delete on purpose comes back from a backup on the next start.

Expect to lose recent changes. At the default schedule, up to 12 hours of changes can be missing.

### C. Restore a chosen backup into a fresh folder

Use this when auto-restore picks the wrong backup, or when no backup passes verification.

```sh
docker compose run --rm soundbucket restore --name soundbucket-2026-11-08T03-00-12-345Z.sqlite.zst
docker compose up -d
```

If no database exists, `--force` is not needed.

### Restore while the server runs

The restore command refuses to run while the server is up:

```
SoundBucket is running (pid N); stop it before restoring
```

Stop the server first, as in step 2 of method A. The lock also covers another container that shares the same volume.

## Upgrades

1. Optional: make a backup first.

   ```sh
   docker compose exec soundbucket node dist/index.js backup create
   ```

2. Get the new source. For example:

   ```sh
   git pull
   ```

3. Compare `.env.example` with your `.env`. Add any new variables.

4. Build the new image:

   ```sh
   docker compose build
   ```

   There is no published image for this project yet. Compose builds the image from the source on your host.

5. Start the new version:

   ```sh
   docker compose up -d
   ```

   Compose stops the old container with `SIGTERM`. It waits up to 30 seconds. The server finishes its shutdown within `SB_SHUTDOWN_DEADLINE_MS` (25 seconds), waiting for a running backup within that time before it closes the database.

6. Watch the log:

   ```sh
   docker compose logs -f soundbucket
   ```

### Deploy order (step-up)

The server now asks for a step-up (current password and two-factor code, or a passkey) before new
recovery codes, an admin password-reset link, an admin TOTP reset, creating or promoting an admin,
and an admin invite. Clients must send the step-up fields for these to work; older ones get
`403 step_up_required` and show a generic error (nothing else breaks). The PWA is served by the
server, so it updates with it (a cached old copy refreshes on the next load). Release the Android
app that knows step-up before the server, or together with it, and say so in the release notes.

Also from this version, over https a browser still holding only the old `sb_session` cookie is moved
to `__Host-sb_session` for one idle period (`SB_SESSION_IDLE_DAYS`) after the first start; after that
it simply has to sign in again.

### What the server does before a migration

On start, if the database already exists and has migrations that are not applied yet, the server:

1. Writes a local snapshot to `data/backups/pre-migrate-<timestamp>.sqlite`. This always happens in this case.
2. If the backup target is S3, uploads a normal backup with the reason `pre-migration`. If this upload fails, the server logs an error and continues. The local snapshot still exists.
3. Runs the migrations.
4. Starts serving.

A new database, with no migrations applied yet, gets no snapshot.

Only the newest three `pre-migrate-*.sqlite` snapshots are kept; older ones are deleted when a new one is written.
Copy one elsewhere if you need it longer.

At startup the server warns when the cache budgets (`SB_SHARE_CACHE_MAX_MB`, `SB_PODCAST_CACHE_MB`, and
`SB_DRIVE_CACHE_BYTES` when Drive is on) plus 1 GiB for the database do not fit the data volume. It is a warning only:
readiness is not affected. Lower the budgets or grow the volume, because a full disk stops every database write.

### Rollback (manual)

The server does not roll back for you. Use this only when the new version fails before users make changes: changes made after the upgrade are lost.

An older version refuses to start on a database that a newer version has migrated. The log says
`Refusing to start: database schema is newer than this build`. Run the newer image again, or restore the
pre-migration snapshot as below. `SB_ALLOW_SCHEMA_DOWNGRADE=true` overrides the check: old code may then misread or
rewrite rows it does not understand, so use it only to read data out, and remove it afterwards.

1. Stop the server:

   ```sh
   docker compose stop soundbucket
   ```

2. Keep the failed database. Move it aside, with its `-wal` and `-shm` files if they exist:

   ```sh
   mv data/soundbucket.db data/soundbucket.db.failed-upgrade
   ```

3. Copy the pre-migration snapshot into place:

   ```sh
   cp data/backups/pre-migrate-<timestamp>.sqlite data/soundbucket.db
   ```

4. Check out the old source, build it, and start it:

   ```sh
   docker compose build
   docker compose up -d
   ```

**Rolling back past migration 0032.** Migration 0031 adds the `books.preached_on` column (sermon dates). Migration 0032
converts "Audiobooks with the sermons layout" libraries and their items to the `sermon` kind, in place. Older
code does not know the `sermon` kind: it would not list those libraries or their items correctly. If you must go back to a
version from before 0032, restore the pre-migration snapshot (`pre-migrate-<timestamp>.sqlite`, steps above) or a backup
made before the upgrade. Do not run old code on the upgraded database. Anything written after the upgrade is lost.
A library's type can never be changed after creation, so there is no setting that undoes the conversion.
## Scanning and covers

A scan reads the bucket listing of one library, groups the audio files into books, probes new or changed
books with `ffprobe` (HTTP range reads of a presigned URL, never a whole download), and writes items,
chapters, people, series and the search index. It only ever reads from the media bucket (`ListObjectsV2`
and `GetObject`), so it works with `SB_S3_READ_ONLY=true`.

- **When.** Every `SB_SCAN_CRON`, once at start (`SB_SCAN_ON_START`), and once when an admin creates a book
  or sermons library. An admin can also scan on demand: `POST /api/libraries/:id/scan` (see `docs/API.md`). Scans are
  background jobs with a run history in `scan_runs`. One scan runs per library, and libraries are scanned one
  after another. A run still `running` after a restart is marked `interrupted`.
- **What a book is.** One folder holding audio files is one book. Folders are read as `Author/Book` or
  `Author/Series/Book`. `Disc 1`, `CD 2` and `Part 3` folders merge into their book. A loose file at the
  library root is its own book. A folder holding several `.m4b` files is split into one book per file when
  their `album` (else `title`) tags differ, or, without tags, when the names do not look like parts of one
  book (`Part 1`, `Disc 2`, `CD3`); `Part 1.m4b` and `Part 2.m4b` with the same album stay one book.
  `Author/Book.m4b` takes its author from the folder; a folder cover only fills in for files with no embedded cover.
- **Hidden, then purged.** A book with a missing file is hidden at once. Its files are purged from the database
  after `SB_SCAN_MISSING_GRACE_HOURS`. Progress and bookmarks are kept.
- **Renamed or moved books are re-linked.** If a new folder holds audio files with exactly the same sizes and
  ETags as a book that went missing inside the grace window, the old item is kept: same id, progress, bookmarks
  and history, new paths. The run reports `relinked`. If the match is ambiguous (more than one candidate), the
  book is not re-linked, a warning `relink ambiguous: ...` is added to the run and a new item is made. Re-encoded
  or re-tagged files (the ETag changes), and renames noticed after the grace window, produce a new item.
- **Safety guard.** If a scan would mark more than 20 files and more than half of the library missing, or the
  listing is empty while files are known, the run fails with `refusing to mark N of M files missing` and writes
  nothing. A library admin or server admin can scan with `{"force": true}` to override. Files that were
  re-linked do not count.
- **Large purges are held.** The guard above only stops a run that would lose half the library. A run that marks
  more than `SB_SCAN_PURGE_HOLD_PERCENT` (20) of a library's files missing, and more than
  `SB_SCAN_PURGE_HOLD_MIN_FILES` (50), still marks them missing (they are hidden) but their automatic purge after
  the grace period is held until an admin decides. The server logs an error line (`purge held until an admin
  releases or cancels it`), counts `sb_scan_purge_held_total` (alert on `increase(...[1h]) > 0`) and adds a warning
  to the scan run. Nothing is deleted while a hold stands, and nothing needs doing for normal small deletions.
  Review and decide with the CLI (works while the server runs) or the API:
  `soundbucket scan holds` lists holds; `soundbucket scan release-hold <library id or name>` lets the next scan
  purge them; `soundbucket scan cancel-hold <library>` keeps them (clears the missing flag; if the bucket still
  lacks the files a later scan marks and holds them again). `GET /api/libraries/:id/scans` shows `purgeHolds`;
  `POST /api/libraries/:id/scan-hold/release` and `/cancel` do the same (library admin). If the listing fails,
  times out or ends early with an error, the run fails and marks nothing missing. Play history is never touched by a purge.
  Hold state lives in `app_settings` (`scan.purge_holds`).
- **Probe-failure guard (books and music).** Probing happens first and nothing is written until it is done. If a
  run ran at least 5 probes and more than half of them failed, it fails with `refusing to write: N of M probes
  failed` and writes nothing (an outage of the bucket or `ffprobe` must not damage the library). `{"force": true}`
  overrides it. Separately, a failed re-probe of a file whose ETag and size are unchanged and that probed fine
  before is treated as transient: the file keeps `probe_status='ok'` and its old probe data, only the attempt time
  and the error are recorded, and the whole book (or album folder) is left as it was, so it stays visible.
  Changed or never-good files that fail are marked `failed` and retried after 24 hours.
- **Cover cache.** Covers are made from a `cover.jpg`-style image beside the book, or the first file's
  embedded picture. They are stored as two JPEGs (720 px and 240 px) in `SB_ART_DIR`. The cache is local to the
  data volume (a PVC on Kubernetes), is not part of backups, and is rebuilt by the next scan if it is lost.
  Nothing is written to the bucket, and nothing in phase 2 writes, copies, tags or deletes a bucket object.
- **Downloads.** `GET /api/items/:id/files/:fileId/download` streams a file through the server (ranges, `ETag`,
  `If-Range`). It does not buffer. Behind Cloudflare, bytes start at once, so the 100 second origin limit is not
  hit. Requests with `?bg=1` come from the web app's Background Fetch and have their own per-user cap.

## Sermons libraries

A sermons library (`kind: sermon`, chosen when the library is created and never changed) is scanned with the same
schedule, guards, re-probe rules and cover cache as a book library. The grouping differs:

- **One file is one sermon.** There is no merging of folders or discs.
- **Folders are `Preacher/[Series/]file`.** The first folder is the preacher (stored as the author) and a second
  one is the series. A leading number in the file name is the position in the series. Deeper folders are ignored
  with a warning in the scan run. Files at the library root have no preacher. The cover is the best image in the
  file's own folder, else the embedded picture.
- **Date preached** (`books.preached_on`, `YYYY`, `YYYY-MM` or `YYYY-MM-DD`). A full date in the file name wins
  (`1985-03-10`, `1985.03.10`, `03-10-1985`), then a `date`, `recording_date` or `TDRC` tag, then a bare year (file
  name, then the `year` tag). A date that led the file name is dropped from the title. The album tag is not used as the
  title. Audnexus lookups are skipped.
- **Dates need a full scan to appear on existing sermons.** A normal scan only re-reads files whose size or ETag
  changed, so sermons scanned before migration 0031 keep an empty date until a full scan:
  **Full rescan** on the library in Admin → Libraries (web and Android; it asks for a confirm) or `POST /api/libraries/:id/scan` with `{"full": true}`. Drive libraries also get a full rescan on the `SB_DRIVE_FULL_SCAN_CRON` schedule (weekly by default). A full scan keeps ids, progress and
  downloads.
- **Not counted as music or books.** Listening stats, Wrapped-style summaries and radio read music plays only. See
  [SERMONS.md](SERMONS.md#stats-wrapped-and-recommendations).
- **Uploads** into a sermons library are placed as `Preacher/[Series/]<file name>`: the preacher is the author hint (else the file's artist tags), the series comes from the series hint only, and every audio file is its own sermon (not one book per session).
- The metric `sb_items{kind="sermon"}` counts them.

Endpoints: [API.md](API.md#sermons-routessermonsts). The contract and product decisions: [SERMONS.md](SERMONS.md).

## Known limits (phase 2)

- Identity is `(library, source folder)`, except for the re-link rule above. Re-encoded, re-tagged, split or
  merged books are new items.
- No metadata editing, uploads, author or series browse pages, collections, transcoding or chapter editing.
- Folder layouts other than the ones described are not guessed.
- Backups: `items`, `progress` and `bookmarks` are in the database backup. A backup whose `progress` table is
  empty while the live one has rows fails its check.

## Music libraries

A music library (`kind: music`) is scanned like a book library: same schedule (`SB_SCAN_CRON`), start-up scan,
scan on library creation, manual scan (`POST /api/libraries/:id/scan`), run history, `full` and `force`, safety
guard and cover cache. Only the differences are listed here; everything in
[Scanning and covers](#scanning-and-covers) not mentioned applies as written. Like the book scan, it only reads
the bucket (`ListObjectsV2` and `GetObject`), so music works with `SB_S3_READ_ONLY=true`.

### Layout: folder = album, tags decide the content

- **One folder that directly holds audio is one album.** `Disc 1`, `CD 2` and `Disk 3` folders (a name that is
  only `cd`, `disc` or `disk` and a number) merge into their parent. `CD1 - Live` is a separate album, and `Part 1`
  is **not** merged (in music it is more often a movement name).
- **Folder names are hints, used only to fill gaps.** `Artist/Album` gives an artist hint. `Artist/Group/Album`
  (for example `Artist/Studio Albums/Album`) uses the first folder as the artist and ignores the group folder. A
  deeper layout is not guessed and logs a warning. An album folder directly under the library root has no
  artist hint. A year such as `(2019)`, `[2019]` or `2019 - ` at the start or end of the folder name is read as the
  year. Decoration such as `(Deluxe Edition)` stays in the title. A leading `Artist - ` is removed when it equals the
  artist hint.
- **Loose audio files** at the library root are grouped by their `album` tag. A root file with no album tag goes
  to an `Unknown Album` of its artist.
- **One folder, several albums.** After probing, a folder is split by album tag when its files carry two or more
  distinct album tags and each tag covers at least two files. One stray mis-tagged file does not split a folder. A
  tag-split album gets its identity from the folder plus the album tag, and uses embedded pictures only (a
  `cover.jpg` in the folder is not assigned to a split album).
- **Audio files** are `.mp3 .m4a .aac .flac .ogg .oga .opus .wav`. `.m4b` is not music. Other extensions are
  ignored. A cover image is a file named `cover`, `folder`, `front` or `albumart` (`.jpg`, `.jpeg`, `.png`,
  `.webp`) in the album folder itself. Dot files, `@eaDir`, `Thumbs.db`, `desktop.ini` and Windows thumbnails are
  ignored.
- **Play order** is disc, then track number. Unnumbered tracks come after numbered ones, then by file name.

### Tags and metadata precedence

Tags come first, folder and file names fill gaps (the reverse of books). Tags are read from the format and the first
audio stream (Ogg and Opus keep them on the stream). Vorbis, ID3 and MP4 spellings are all understood.

| Field | Source, first that applies |
| --- | --- |
| Album title | `album` tag (most common value among the tracks), else the folder name, else `Unknown Album` |
| Album artist | `albumartist` tag on most tracks. Else `Various Artists` if the compilation flag is set on most tracks. Else the one artist all tracks share. Else the folder's artist hint, when it is the most common track artist. Else `Various Artists`. With no artist tags at all: the folder's artist hint, else `Unknown Artist`. |
| Year | `date` or `year` tag (most common value), else the year in the folder name |
| Track title | `title` tag, else the file name without its leading track number (`01 - `, `01. `, `1-03 `, `A1 `) |
| Track and disc number | `track` and `disc` tags (`3/12` means 3), else the leading digits of the file name, else the merged disc folder, else disc 1 |
| Guest albums | An album whose album artist is a combined credit (`Artist, Guest`) and whose first artist has an album of the same title in the library is shown as part of that album, not as a separate one. Track credits keep the guest. Applied at the end of every scan; undone automatically if the main album goes away |
| Track artists | An explicit `ARTISTS` tag if present, else the `artist` tag. Split on `;` (and NUL) always, and on `/` only when a part is an artist already in the library, the album artist, or a whole artist elsewhere in the same scan (`Thomas Bergersen/Merethe Soltvedt` splits; `AC/DC` stays whole). `,`, `&` and `feat.` never split. With no tag, the album artist. Albums scanned with an older rule are re-read once on the next normal rescan |
| Genres | The `genre` tag, per track. `;` and NUL always separate genres. ID3 numbers (`17`, `(17)`, `(17)(13)`, `(4)Eurodisco`) become the ID3v1 name (list 0 to 125); an unknown number is dropped. `/` and `,` separate genres only when it is clearly a list: every part is at least 3 characters (`Rock/Pop` and `Rock, Pop` split; `AC/DC` and `N/A` do not), and a `,` list with a part starting `&` or `and` stays whole (`Folk, World, & Country`). `&` and `+` never split (`Drum & Bass`, `R&B`). Placeholders (`Unknown`, `None`, `Other`) are dropped, names are capped at 60 characters, duplicates ignoring case and accents are merged, at most 8 per track. A genre is one row per library, named after the first spelling seen; one with no tracks left is removed by the next scan. Only for a track whose file has no genre tag at all: with `SB_MUSICBRAINZ_ENABLED=true` it gets its album's MusicBrainz genres (release group, else artist, at most 5; see the enrichment section). Tag genres always win |
| Artist sort name | `artistsort` or `albumartistsort` tag, else the name with a leading `the`, `a` or `an` removed. There is no "Last, First" inversion |

- A file with no tags at all is still a track: its title comes from the file name, its artist is `Unknown Artist`
  and its album is `Unknown Album` (or the folder name).
- Empty or unreadable tags are never errors. Values are trimmed and capped at 500 characters.
- `compilation` becomes the album type `compilation`. MusicBrainz enrichment can fill the other types.
- **Artists belong to a library**, matched by a normalised name (lower case, accents folded, whitespace collapsed).
  The same name in two libraries is two artists. Artists no album refers to any more are removed at the end of a
  scan.
- Embedded MusicBrainz ids (`musicbrainzalbumid`, `musicbrainzreleasegroupid`, `musicbrainzartistid`,
  `musicbrainzalbumartistid`, `musicbrainzrecordingid`) are kept. A track's `musicbrainztrackid` is a different kind
  of id and is ignored.

### Visibility is per track

A missing file, or a file that fails to probe, hides **that track** only. The album
stays visible with its remaining tracks and disappears only when no visible track is left. After
`SB_SCAN_MISSING_GRACE_HOURS` the missing file and its track are purged from the database. Playlist entries are not
touched: they stay, are counted as unavailable (`unavailableCount`) and come back by themselves if the file returns.
Track counts, durations and disc counts in responses cover visible tracks only.

A file whose codec is ALAC is not playable in Chrome. It is skipped with the warning `unsupported codec alac: <key>`
and counted as `probe_failed`.

### Re-link: renames keep their ids

- **Album re-link**, as for books: a new folder whose files have exactly the sizes and ETags of one lost album (missing
  within the grace window) takes over its item, tracks, cover and `added_at`. The run reports `relinked`.
- **File re-link**, new for music: a new file whose size and ETag match exactly one lost file of the same library
  is re-keyed, and its track keeps its id. So renaming one file, or moving a track to another album folder,
  keeps playlist membership and offline copies. The run reports `filesRelinked`, and `sb_scan_files_total` counts
  `relinked_file`. A file with no ETag cannot match.
- If a match is ambiguous, nothing is re-linked, a `relink ambiguous` warning is added to the run and a new item
  is made. Re-linking never touches the bucket.

### Rescans and cost

A folder whose files (keys, ETags, sizes) and sidecar cover are unchanged is not probed and not written. A folder
that changed in any way is re-probed **in full**: all of its files, not just the changed ones, because tags are not
stored between scans. Re-uploading one track of a 12-track album therefore probes 12 files. Probing is
`ffprobe` range reads at up to `SB_SCAN_PROBE_CONCURRENCY` at a time. The first scan of a large library is slow
by design; it runs as a background job and the app stays usable: each album (or book) is written in its own short
transaction and the server serves requests between them, so a member may briefly see a rescan half applied. A
shutdown during the write phase stops it between two albums; the next scan finishes the rest. A corrupt file is a `probe_failed` warning and
does not stop the other tracks of its album. The probe-failure guard and the keep-on-transient-failure rule
under the book safety guard apply to music too.

**The first scan after upgrading to genres re-reads tags once.** Each track records the tag version it was read with.
A library scanned before genres existed has every track on version 1, so the next normal scan (scheduled or manual,
not forced) probes each of those files once more (headers only, same concurrency, read-only on the bucket) and stores
its genres. Nothing else changes: track and album ids, album grouping, covers, play history and playlists stay as
they are. Folders that were rewritten anyway (new or changed files) get their genres in that write. A file whose
probe fails keeps its old version and is tried again on the next scan, with a `tags could not be re-read` warning.
Once every track is on the current version, unchanged folders are not probed again. For about 1,000 tracks that is
1,000 range reads.

### Covers

Per changed album: a sidecar image in the album folder first, else the picture embedded in the first track (in
play order) that has one. Two JPEGs (720 and 240 px wide) are written to `SB_ART_DIR`, shared between albums with
identical art. A missing cover is not an error. The cache is not part of backups, and the next scan rebuilds a
lost file. With enrichment on, an album that still has no cover can get one from the Cover Art Archive.

### MusicBrainz and Cover Art Archive enrichment (optional)

**Off by default** (`SB_MUSICBRAINZ_ENABLED=false`). With it off, the server makes no request to MusicBrainz or the
Cover Art Archive at all.

When on, a separate background pass (`SB_MUSICBRAINZ_CRON`, up to `SB_MUSICBRAINZ_BATCH` albums each time, never
while a scan runs and never inside one) fills **empty** fields of albums that have not been matched yet:

- Year, album type, the release and release-group ids, the album artist's MusicBrainz id, and the cover (from the
  Cover Art Archive, only when the album has none).
- **Genres, for files without a genre tag.** A track keeps the genres from its own tag when it has any. Otherwise
  it gets the album's MusicBrainz genres: those of the release group, or, when it has none, of the first credited
  artist. At most 5, most voted first. They are stored on the album (`mb_genres`) and a rescan keeps applying them
  to untagged files; a file that gains a genre tag switches to its tag genres. Albums matched before this existed
  (or whose genre fetch failed) get a genres-only catch-up in later passes, after the pending albums, within the same
  batch size. This costs one or two extra requests per album.
- It never renames anything, never changes a track title, an artist name, a track number, an existing cover or a
  tag, and never writes to the bucket. Per-track recording ids are not fetched.
- **Matching is conservative.** An album with an embedded release id is looked up directly. Otherwise a search by
  album title and album artist (the artist is left out for `Various Artists` and `Unknown Artist`) must return a
  score of at least 95, the same title, the same artist (or the album is a compilation), and no fewer tracks than
  ours minus 2. A release within 2 tracks of ours is preferred; a partial album (a few tracks of a bigger record)
  matches the full record. Several acceptable results from different release groups are ambiguous (unless only
  one of them is an Album), and nothing is filled.
- State is in the database (`pending`, `matched`, `nomatch`, `error`), so a restart loses nothing. Rescanned or
  changed albums go back to `pending`. Albums with `error` are retried after 7 days and `nomatch` after 30 days.
  Enabling the feature later works through the whole library gradually, about two to three requests per album.
- **Rate limit: one request per second in total**, across all libraries and both hosts, one at a time (the code
  waits at least 1.1 seconds between request starts). This is MusicBrainz's rule, so it is not a setting. A `429`
  or `503` answer honours `Retry-After` (30 seconds if absent), stops the pass and leaves the rest `pending`.
  Three failures in a row also stop a pass. The next pass is the retry.
- Every request carries `User-Agent: SoundBucket/<version> ( <SB_MUSICBRAINZ_CONTACT> )`. Timeouts are 10 seconds,
  JSON responses are capped at 2 MB and images at 10 MB, and at most one redirect is followed (the Cover Art Archive
  redirects to its storage host). Only the configured base URLs are contacted, over `https` (loopback is allowed
  for tests).

#### Privacy statement

With enrichment on:

- **MusicBrainz** sees your **album titles**, **album artist names** and **MusicBrainz ids** (MBIDs) taken from
  your tags. For genres it also looks up the release group and the first credited **artist's MBID**, which come
  from MusicBrainz's own answer or from your tags.
- The **Cover Art Archive** (and the storage host it redirects to) sees **MBIDs**.
- Both also see your server's IP address and the contact value in the `User-Agent` that you set.
- **Nothing about your users** is sent: no usernames, listening history, playlists or library names.
- It is **off by default**, and sends at most **one request per second**.

If that is not acceptable, leave `SB_MUSICBRAINZ_ENABLED=false`. Browsing, search, playback and covers from
tags work the same, with whatever the tags and folders provide.

### Play history and playlists

Music has no progress: no resume position and no "finished" state. The only per-user music data is **playlists**
(private to their owner, edited online only) and an append-only **play history** (`play_history` rows with
`target_type = 'track'`) used for the Home shortcut tiles. A play is recorded when the client reports at least
`SB_PLAY_MIN_SECONDS` of real listening (or half of a shorter track). There is no history endpoint, no statistics and
no retention job in this phase.

`playlist_tracks` has no foreign key to tracks on purpose: a purged track, or a restore followed by a scan, never
silently shortens a playlist. Backups include `albums`, `tracks`, `playlists` and `playlist_tracks`, and a restore
followed by a scan keeps track ids (a track's id follows its file).

### Liked songs, home rows, smart playlists and radio (phase 8)

Phase 8 adds personal music features. They need no new secret, no new service and no cluster change: one image
bump, and migration `0018_music_personal` (additive: `track_likes`, `users.likes_updated_at`,
`playlists.kind` and `rules_json`, two `play_history` indexes). Nothing leaves the server: there is no call to
Spotify, Last.fm, ListenBrainz or any other recommendation service.

- **Privacy.** Likes, smart playlists and the home rows are private to the member, like playlists and play history.
  No admin route reads them. They are part of the backup (`track_likes`, `playlists`, `play_history`).
- **Computed live, no background job.** Smart playlists are evaluated when read and radio batches when asked for;
  the music home rows are cached in memory for 60 s per member (a play or a like invalidates it; a restart clears
  it). Nothing is precomputed or stored besides the likes themselves, so there is nothing to rebuild after a restore
  or a rescan. Budgets, measured against 20 000 tracks and 50 000 plays: home rows under 150 ms, a smart playlist
  under 200 ms, a radio batch under 300 ms (`npm run test:slow` repeats the measurement).
- **Radio rate limit.** 30 radio batches per member per minute, in memory per process, answered with
  `429 rate_limited` and `Retry-After`. Counted in `sb_auth_rate_limited_total{scope="radio"}`. Like writes share
  the per-session write limit of playlists (120 a minute).
- **The co-listening threshold.** Radio can use what other members listened to, but only in aggregate: a pair of
  tracks counts as "played together" server-wide only when at least **3 different members** played both within one
  session (plays less than 30 minutes apart, looked at for the last 365 days). The threshold is a `HAVING
  count(DISTINCT user_id) >= 3` in the query, so pairs below it never leave the database. It protects members from each
  other: with fewer than three people the server-wide signal never fires, and one person's habits can never be read
  off another's radio. Below the threshold only the member's own history is used. On a server with one or two
  listeners radio is therefore driven by artist, genre and the member's own history.
- **Scope.** Every list is limited, in SQL, to the libraries the member can reach and to visible tracks. A track
  liked or played before access was removed is hidden, not deleted, and comes back with the grant. Deleting a library
  (admin-created) removes its likes; deleting a user removes theirs.
- **Metrics.** `sb_likes` (rows), `sb_like_writes_total{op}` (`like`, `unlike`), `sb_playlists_by_kind{kind}`
  (`manual`, `smart`; `sb_playlists` keeps counting all playlists), `sb_smart_playlist_eval_seconds` (histogram),
  `sb_radio_requests_total{seed}`, `sb_radio_seconds` and `sb_radio_candidates` (histograms). No label holds a name,
  a title or a user.
- **Known limits (phase 8).** Radio quality depends on tags: an untagged library with few plays falls back to
  "same artist, else random". A new server has no co-listening history, so radio is genre- and artist-driven for a
  while. Smart playlists, the home rows and radio need the network (downloaded snapshots play offline). Likes and
  smart playlists are per member; there is no sharing. A smart playlist is capped at 500 tracks and counts toward
  `SB_PLAYLIST_MAX_PER_USER`. Listing playlists evaluates every smart playlist of the member, so a member with
  dozens of them pays for each on that call.

### Known limits (music, phase 3)

- Identity is `(library, source folder)`, with two re-link exceptions (an album folder, and a single file). The same
  album in two unrelated folders is two albums. A re-tagged, re-encoded or re-uploaded file (a new ETag), or a
  rename noticed after the grace window, is a new item, and its old playlist entries stay "unavailable".
- A changed album folder is re-probed in full (see above).
- No gapless playback, crossfade, ReplayGain, lyrics, ratings, tag editing or artist images. (Genres were added
  later: see the Genres row above. They come from file tags first, else from MusicBrainz when enrichment is on, with no editing and no genre art.) No uploads, no
  Lidarr, no Spotify and no OpenSubsonic API.
- Not playable in browsers: ALAC (skipped with a warning), and WMA, AIFF, APE and similar (not scanned). Real
  transcoding is a later phase.
- Enrichment fills empty fields. It cannot rename or fix wrongly tagged music.
- A tag-split album (several albums in one folder) gets embedded art only.
- Playlists cannot be shared or nested, there is no queue to edit by hand (radio and autoplay, phase 8, extend it),
  and playlist edits need the network. Smart playlists arrived in phase 8, see above.

## Podcast libraries

A podcast library (`kind: podcast`) holds shows; a show is an RSS feed the server polls for new episodes. This is the
one feature where the server makes outbound requests to addresses that users and publishers choose, so it has its own
address policy (below) and a privacy statement.

- **Create the library** on the Admin tab (`/admin`, Libraries section, server admins only), with kind `podcast` and a
  bucket prefix such as `podcasts/`. The prefix is used only for episodes the server keeps in the bucket (stream mode never
  writes there). It must not overlap another library's prefix.
- **Add a show** with a feed URL. Anyone with access to the library can add one; the caller becomes its adder. The server
  fetches the feed in the request, with a 15 second budget, so a wrong address fails at once with a clear error. Anyone
  with access to a podcast library can also search the iTunes directory for a feed (discovery).
- **The Podcasts page explains a missing library.** With no podcast library, an admin sees "To add podcasts, first create
  a podcast library." with a link to `/library`; anyone else sees "Ask an admin to set up a podcast library." (not while
  offline). A show's cover is fetched in the background after it is added, so the page re-reads the list a few times
  (3, 6, 12 and 24 seconds) while any show still has no cover, then stops.
- **A podcast library is never scanned.** `POST /api/libraries/:id/scan` on one answers `400 unsupported_library_kind`. A
  file put under the prefix by hand is ignored.
- **Who sees what.** Everyone with a grant can read, follow and play. Library admins and server admins manage every show.
  The user who added a show manages that show too (storage mode, retention, refresh, remove, clear). Pinning stays with
  library admins. Shows added before the adder was recorded (migration 0007) have none, so only admins manage them. The
  feed URL, the last error and the poll diagnostics are shown only to managers, because a private feed's URL carries its
  secret token. The feed URL is never written to the audit log or the server log (only its host).
- **Saving episodes to storage.** Streaming needs no storage and is always allowed. Saving (`preserve`) needs a writable
  bucket (`409 bucket_read_only` otherwise) and room in the adder's allowance: a non-admin with no allowance is refused
  with `403 no_storage_allowance`, and one whose allowance is full with `413 quota_exceeded`. Server admins are unlimited.
  Library admins who are not server admins need an allowance too. Saved copies count as the adder's storage used. An
  episode whose download would not fit is skipped, stays streamable, and is marked failed with `storage_full`; polling
  does not retry it, a manual refresh does, and managers see the count as `storageFullCount`. Shows with no adder count
  against nobody's allowance.
- **Backups** include shows, episodes, follows and episode progress (the backup check counts `podcasts`, `episodes` and
  `podcast_follows`). After a restore the next poll keeps episode ids. Stored episode objects stay in the media bucket, and
  the audio cache is not backed up.
- **Existing data.** Phase 3 and earlier behaviour is unchanged. `GET /api/libraries` counts shows as the items of a
  podcast library. The audiobookshelf importer can bring over subscriptions only (see [CLI.md](CLI.md)).

### Polling

- A pass runs on `SB_PODCAST_POLL_CRON` (and once, 30 seconds after start). It picks up to `SB_PODCAST_POLL_BATCH` feeds
  that are due, oldest first, `SB_PODCAST_POLL_CONCURRENCY` at a time and one at a time per host. With nothing due, a pass
  makes no request. A pass never overlaps a running one and does not wait for library scans.
- Each poll is a conditional request (`If-None-Match`, `If-Modified-Since`), so an unchanged feed costs one small `304`.
  The next poll is the interval (`SB_PODCAST_POLL_MINUTES`, or the show's own, or the feed's `<ttl>` if larger) with 10
  percent jitter. State is in the database, so a restart loses nothing.
- Episodes are matched by their feed `guid`, so ids, progress and pins survive a changed title, link or enclosure URL.
  **Episodes that drop out of a later feed are kept.** Many feeds list only the latest N.
- A failed poll backs off (interval times 2 for each failure, at most 24 hours). The show shows `error` from the third
  failure in a row and goes back to `ok` on success. `410 Gone` marks the show `gone` and stops polling; episodes stay.
- A permanent redirect (`301` or `308`) of the feed address, on the first hop, updates the stored URL. `itunes:new-feed-url`
  is ignored on purpose, because it is a hijack vector. An admin can add the new address as a new show.
- Managers can refresh a show now (`POST /api/podcasts/:id/refresh`, once a minute per show).
- Parser limits: RSS 2.0 only (Atom, JSON Feed and HTML are `not_a_feed`), a feed with `<!DOCTYPE` or `<!ENTITY` is
  refused (no entity expansion), the size cap is `SB_PODCAST_MAX_FEED_MB`, and elements may nest 100 levels deep.
  Items without an audio or video enclosure are skipped. HLS (`.m3u8`) is skipped with a warning.

### The outbound address policy

Feed URLs, enclosure URLs, cover URLs and directory results are untrusted. Every request the server makes for them goes
through one client with these rules. A rule that fires is reported to the client only as `feed_url_blocked`, so the API
cannot be used to map your network.

- **Scheme and port.** Only `http` and `https`, on port 80 or 443. No user name or password in the URL, at most 2048
  characters. Names such as `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.localdomain` and `*.home.arpa` are
  refused. Odd spellings of IP addresses (decimal, octal, hex, short forms, IPv6 brackets) are normalised first and judged
  as the address they really are.
- **Address.** After DNS, every address the name resolves to must be public. Refused ranges include loopback, private
  (`10/8`, `172.16/12`, `192.168/16`), link-local and cloud metadata (`169.254/16`), carrier-grade NAT (`100.64/10`, which
  **includes Tailscale** and some cloud metadata addresses), documentation and benchmark ranges, multicast and reserved
  space, and the IPv6 equivalents (`::1`, `fc00::/7`, `fe80::/10`, `ff00::/8`). IPv6 forms that embed an IPv4 address
  (v4-mapped, NAT64, 6to4, v4-compatible) are judged by the embedded address. If any one answer is private, the whole name
  is refused.
- **No DNS rebinding.** The connection is made to the address that was checked, not to a second lookup of the name.
- **Redirects** are followed by hand, at most 5, and every hop is checked again. A public URL that redirects to
  `http://169.254.169.254/` is refused at that hop. No cookies, no `Referer`, no credentials are ever sent, and proxy
  environment variables are ignored.
- **Size and time limits.** Feeds are capped (`SB_PODCAST_MAX_FEED_MB`, decompression included). Episodes are capped
  (`SB_PODCAST_MAX_EPISODE_MB`) and a body is aborted mid-stream the moment it passes the cap. Covers 10 MB, directory
  answers 1 MB.
- **User-Agent** is `SoundBucket/<version>` and nothing else.

**`SB_PODCAST_ALLOW_HOSTS`** is the only way to reach a host on your own network (a self-hosted feed, a podcast tool on
the LAN). Entries are host names, IPs, `host:port` or CIDRs, comma separated, for example
`feeds.lan,10.0.0.0/24,192.168.1.5:8080`. A matching host is exempt from the address and port rules, nothing else is
widened. An entry matches only a URL whose host is that name, or is itself an IP literal inside that IP or CIDR; a
different host name that merely resolves into a listed address stays blocked. An IP or CIDR entry with no port allows
ports 80 and 443 only; give `10.0.0.5:8080` for one port or `10.0.0.5:*` to allow every port of that single address
(a CIDR cannot carry a port). It can be set only in the environment, never through the API, so a library admin cannot use it. Treat it as a
security decision: anything a manager can add as a feed can then reach the listed hosts, and the server prints a startup
warning whenever it is set.

Watch `sb_podcast_ssrf_blocked_total{stage}`. A spike means someone is probing: an alert is worth setting.

### Storage modes

Every show has a storage mode.

| Mode | What happens |
| --- | --- |
| `stream` (default) | Nothing is written to the bucket. An episode plays from the publisher's address, or through the server's proxy. |
| `preserve` | The server downloads new episodes (and, when asked, the newest N existing ones) and stores them in the bucket under the library prefix, then plays them from there. |

- A **preserved copy** is made by a background worker (`SB_PODCAST_PRESERVE_CONCURRENCY`): download to `<SB_DATA_DIR>/tmp/podcasts`,
  check it with `ffprobe` (it must be real audio with a duration, in a codec browsers play, or it fails as `not_audio`),
  upload, verify, then record it in one transaction. Temporary files are removed in every outcome, and an interrupted
  `running` job is re-queued at startup. A failed attempt retries with growing delays and gives up after 5
  (`preserve_state` `failed`). A refresh of the show, or a new pin, tries again.
- **Download limits.** Besides the size cap and a 30 s idle limit, a preserve or audio-cache download stops after 2 hours in
  total, or when it moves less than 32 KB/s over a 60 s window (a publisher trickling bytes). It then counts as a failed
  attempt (`fetch_timeout`) and the queue moves on. Audio-cache builds run at most two at a time (the rest wait), need free
  space in `<SB_DATA_DIR>/tmp` like preserve does, and `POST /api/episodes/:id/audio` allows 10 new builds per session per
  minute (`429` after that).
- **What `ffmpeg` and `ffprobe` accept.** Each job works in its own empty directory under `<SB_DATA_DIR>/tmp/podcasts`. The
  downloaded file's first bytes must match its enclosure class (a video enclosure must be an MP4-family file; audio must be
  MP3, AAC, Ogg, FLAC, WAV or M4A), and the matching demuxer is named on the command line, so a playlist or script posing as
  media is refused as `not_audio` before any tool reads it.
- **A copy is never left unreferenced.** If the feed was switched to `stream`, or the show removed, while an upload was
  running, or if recording the copy fails, the object that run just uploaded is deleted again (that key is one this run
  created; nothing else is ever deleted this way).
- **Keys.** `<prefix><show title> [<8 hex>]/<yyyy-mm-dd> <title> [<8 hex>].<ext>`. Names are cleaned of `/ \ : * ? " < > |`
  and control characters and capped in length. The server never overwrites an existing object (a clash gets a `-2` suffix),
  and refuses any key outside the library prefix.
- **Pinning** an episode keeps its copy whatever the mode and retention, and queues the copy if there is none.
- **Playing a preserved copy** needs no download permission: it is a presigned bucket URL, or, through the proxy, the same
  download code as books and tracks.
- **Read-only bucket.** `preserve` needs a writable key. With `SB_S3_READ_ONLY=true`, choosing `preserve`,
  pinning and clearing are refused with `409 bucket_read_only` and the message "This server's bucket is read-only, so
  episodes can't be kept on it. Streaming works." Nothing changes, and `GET /api/podcasts` reports
  `capabilities.preserve: false` so the app can say so before a user tries. If a show was already `preserve` when the bucket
  became read-only, its worker leaves episodes queued (one warning per pass, `sb_podcast_preserve_total{outcome="read_only"}`)
  and downloads nothing; the retention sweep is skipped too.
- **Switching modes.** To `preserve`: new episodes are queued, and `backfill` adds the newest N existing ones that retention
  would keep (default 0). To `stream`: queued and failed work for unpinned episodes is dropped at once (a download already
  running finishes without keeping anything), and existing copies stay until they are cleared or retention expires them. A
  pin still makes a copy in a `stream` show.
- **A podcast library keeps its kind and prefix** while it has shows or stored episodes (`409 library_in_use` on the admin
  change), because another kind's scanner would adopt the copies and removing a show's objects needs the original prefix.
- **Removing a show** keeps its stored objects in the bucket by default (the response header `x-sb-preserved-kept` says how
  many). Delete them with `deletePreserved=1`, which deletes the recorded objects first and aborts, keeping the show, if
  one delete fails.
- A stored object that has disappeared from the bucket is noticed when it is used (a `404` while playing) or swept. The
  copy is marked missing (`files.missing_since`), the episode falls back to the publisher's file, and in a `preserve` show it
  is queued again.

### Retention

Retention applies to the **unpinned stored copies** of a show only, never an episode's record, metadata or anyone's progress.

| Kind | Meaning |
| --- | --- |
| `all` (default) | Never expire a copy. |
| `last_n` | Keep the N newest episodes of the feed by publication date (copied or not). Copies of older ones expire. |
| `days` | Copies of episodes published more than N days ago expire. |

- Retention is evaluated after every poll of the feed, after every change to the show and on the daily housekeeping run. It
  sets or clears the expiry mark: loosening the policy clears marks.
- **Grace.** A copy is deleted only when it has been expired for `SB_PODCAST_RETENTION_GRACE_HOURS` (default 24). A mistaken
  change is reversible inside that window.
- **The delete** is `DeleteObject` of the key recorded in that episode's own database row, which must start with the
  library prefix. The server never deletes from a listing or by pattern. Before any bucket call it re-checks, in one
  transaction, that the episode is still unpinned, expired past the grace under the current policy and still points at that
  copy, and detaches the copy (a pin that arrives afterwards queues a new one). It then checks the object with a `HEAD` and
  deletes it only if its ETag and size equal what was recorded; a replaced or restored file is left alone (warning in the
  log) and only the server's record is dropped. If the delete fails, the copy is put back and the next sweep retries. Only
  objects the server created are ever deleted. Afterwards the episode plays from the publisher again if the enclosure still
  works.
- A read-only bucket skips the sweep (counted, one warning) and leaves everything as it is.
- "Clear preserved copies" (`POST /api/podcasts/:id/preserved/clear`) expires every copy now, subject to the grace. It
  exists for the cleanup after switching a show back to `stream`. With "include pinned" it also unpins. In a `preserve`
  show the next retention evaluation applies the policy again, so a clear is only lasting for `stream` shows.

### Playback sources

For each episode the server picks, in this order: a healthy preserved copy (a presigned bucket URL); else the publisher's own
`https:` address (the browser plays it directly); else the server's proxy (`http:` enclosures, or everything when
`SB_PODCAST_PROXY_ALL=true`). The proxy is also the fallback when a direct URL fails in the browser, for example when a
publisher blocks the request or an `https` address redirects to `http` and is blocked as mixed content.

- **Direct play** means the publisher sees the listener's address, not the server's.
- **The proxy** (`GET /api/episodes/:id/fetch`) costs server bandwidth. It forwards `Range`, never returns upstream error
  text, destroys the connection if the publisher cuts a file short (so a truncated file cannot look complete), and is
  limited per user (`SB_PODCAST_PROXY_MAX_PER_USER`). Some publishers refuse data-centre addresses.
- **Web headers.** Direct play needs the browser to load media from any `https:` origin, so the `Content-Security-Policy`
  `media-src` is `'self' blob: https:` (plus the bucket origin when the bucket address is `http:`, for example dev MinIO).
  The page also sends `Referrer-Policy: no-referrer`, so publishers never see your app's address in a `Referer`.
  These two changes apply to the whole app, not only podcasts.

### Video episodes

- An enclosure is video when its type is `video/mp4`, `video/x-m4v` or `video/m4v`, or its path ends in `.mp4` or `.m4v`
  with no useful type. Only MP4 and M4V video is supported. HLS, YouTube-only and Spotify-only shows are not (a feed with
  no playable item fails to add as `no_playable_episodes`).
- Episodes are marked audio or video, and the app can offer "listen" or "watch". Playing the video itself uses the same
  sources as audio.
- **Preserving** a video episode: with the show's `keepVideo` off (default) the server extracts the audio track with
  `ffmpeg` and stores only that (`.m4a` or `.mp3`). With `keepVideo` on, the original MP4 is stored as it is. `keepVideo` applies to
  copies made after the change.
- **Extraction is a lossless remux, not a transcode.** It copies AAC into `.m4a` and MP3 into `.mp3`. Audio in any other
  codec inside a video file (AC-3, E-AC-3, Opus in MP4 and so on) is not converted: extraction fails with
  `unsupported_audio_codec` and that episode stays stream-only. Transcoding is a later phase.
- `ffmpeg` only ever reads a local file the server wrote itself, under `<SB_DATA_DIR>/tmp/podcasts` or the audio cache,
  never a URL.

### The audio cache

For a video episode in a `stream` show, offline listening needs an audio-only file without writing to the bucket (so it also
works read-only). The server builds one on demand when a user with download permission asks
(`POST /api/episodes/:id/audio`) and keeps it in `<SB_DATA_DIR>/podcast-cache`.

- It is regenerable and **not part of backups**. Deleting the folder loses nothing but time.
- Capped by `SB_PODCAST_CACHE_MB` with least-recently-used eviction, and files not used for 7 days are removed by the
  housekeeping job. `sb_podcast_audio_cache_bytes` shows its size.
- One extraction at a time, limited by `SB_PODCAST_EXTRACT_TIMEOUT_SECONDS` and `SB_PODCAST_MAX_EPISODE_MB`. A failure is
  reported as `422 audio_extract_failed` and remembered for 10 minutes so clients do not loop.
- Audio episodes never use the cache.

### Privacy statement

- **Publishers** see the address the request comes from and `SoundBucket/<version>`. For proxied, polled, preserved and cover
  requests that is the server's address. For direct play it is the listener's address. They see nothing about users and,
  because of `Referrer-Policy: no-referrer`, not the app's address. A private feed's token is part of the URL they already
  know.
- **Apple (iTunes Search)** sees the search terms typed into discovery, and the server's address. Only admins and library
  admins can search, only when they type a search, and nothing about users is sent. Searches are cached in memory for 10
  minutes and spaced 3 seconds apart. Turn it off with `SB_PODCAST_SEARCH_ENABLED=false`.
- **No artwork** is requested from the directory. A show's cover comes from its own feed after adding.
- With no podcast feeds and discovery unused, the server makes no podcast-related outbound request. `SB_PODCASTS_ENABLED=false`
  guarantees it.
- Feed URLs (which can contain secrets) are never logged or audited (host only) and are visible only to managers.

### Held episodes (GUID churn)

When a refresh of a `preserve` feed finds that most of its episodes are new at once (more than 25 and more than half
of what the feed had, as when a host rewrites its GUIDs), the new episodes are added but **not queued for download**;
the server logs a warning and counts `sb_podcast_guid_churn_total`. Nothing else decides to download them later, so
an admin queues them when the feed is judged sane:

- `soundbucket podcast held` lists feeds with held episodes.
- `soundbucket podcast release-held <podcast id or exact title> [--limit N]` queues them for download, newest first
  (`--limit` queues only the newest N; the rest stay held). Retention still expires copies it would not keep.
- API (feed owner or library admin): `POST /api/podcasts/:id/held/release` with optional `{ "limit": N }`, answering
  `{ "queued": n, "stillHeld": m }`.

The holds are kept in `app_settings` (`podcast.churn_holds`).

### Podcast metrics

Podcast metrics are listed with the others under [Metrics](#metrics). No label holds a title, URL, host name, key or user.
Useful alerts:

```promql
increase(sb_podcast_ssrf_blocked_total[1h]) > 0
sb_podcast_feeds{status="error"} > 0
sb_podcast_preserve_pending > 0   # for longer than expected
```

### Known limits (podcasts, phase 4a)

- Feeds on your own network are blocked by design. The only way in is `SB_PODCAST_ALLOW_HOSTS`, which is a security
  decision. Ports other than 80 and 443 are blocked the same way.
- **Preserve writes to the media bucket.** It needs a writable key. On a read-only key it is refused with a clear message
  and stream mode keeps working. Retention deletes only objects this app created and recorded. No scan adopts preserved
  objects: if the database is lost without a backup, the copies stay in the bucket but nothing refers to them. A deleted
  object is noticed only when it is used or swept.
- Podcast libraries are not scanned.
- Private feeds work only through a token in the URL (no HTTP authentication, no cookie login). The URL is stored and shown to
  managers.
- No bookmarks on episodes, no play queue or auto-advance, no OPML import or export, no push notification for new episodes,
  no chapters, transcripts or people (`podcast:` tags are ignored), no skip-silence, no paged feeds (RFC 5005), and
  `itunes:new-feed-url` is not followed (a `301` is).
- The duration of a stream-mode episode is the feed's claim until the player reports the real one. A wrong value affects only
  the list display and the first progress write.
- Video: MP4 and M4V enclosures only. Extraction is a remux; audio that is not AAC or MP3 inside a video container is
  not transcoded, so that episode stays stream-only.
- `http:` enclosures, and publishers that block data-centre addresses, need the proxy. That costs server bandwidth and the
  publisher may refuse it.
- Importing from audiobookshelf brings over subscriptions only, no episodes and no episode progress.

## Uploads and user libraries

Phase 5: admins, library admins and users with a *can upload* grant can put audio into the bucket through
SoundBucket, inside per-user quotas, and into libraries they create themselves. Everything before phase 5
only read the bucket.

### How it works

1. `POST /api/uploads` creates a session for one library (one book, or a batch of tracks). It checks
   permission and quota and writes nothing to the bucket.
2. The PWA sends the file in chunks (`SB_UPLOAD_CHUNK_BYTES`, default 50 MiB) with `PUT`. Each chunk is
   streamed into an S3 multipart upload under `incoming/<uploadId>/<fileId>` in the target library's bucket. A
   restart loses nothing: parts are discovered with `ListParts`.
3. `POST .../complete` returns at once; a background worker finishes the multipart, checks the size, probes
   the file with `ffprobe` (range reads on a presigned URL, as the scanner does), computes the destination
   folder from the typed hints and the tags, refuses to overwrite, checks the quota with the real size,
   `CopyObject`s into the library, records the object in the upload ledger, deletes the staged object and starts
   a targeted scan of the new folders. A half-uploaded file is never visible to a scan.
4. Placement: sermons `[Preacher/][Series/]<file name>` (preacher from the author hint, else the artist tags; series from the hint only; one sermon per file); books `[Author/][Series/]<seq - >Title( (year))( {narrator})/file`, one book per session, typed
   hints win over tags; music `<Album Artist>/<Album>/file`, tags win and hints fill gaps. An existing folder
   with the same name (case and accents ignored) is reused. A destination that exists is a per-file
   `destination_exists`, never a replacement.

**Streaming spike result:** over plain HTTP (local MinIO) and HTTPS the AWS SDK streams the request body
directly when the `uploads` client sets `x-amz-content-sha256: UNSIGNED-PAYLOAD` (a build-step middleware on
that client only). No spooling to disk, so no `/tmp` sizing is needed and memory per in-flight part is about
1 MiB whatever the chunk size.

### Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_UPLOADS_ENABLED` | `true` | Kill switch (`409 uploads_disabled`) |
| `SB_UPLOAD_CHUNK_BYTES` | 50 MiB | Part size, 5 to 95 MiB (Cloudflare limits bodies to 100 MB). Lower it for slow uplinks |
| `SB_UPLOAD_MAX_FILE_BYTES` | 4 GiB | Per audio file, at most 5 GiB (one `CopyObject`) |
| `SB_UPLOAD_MAX_COVER_BYTES` | 10 MiB | Per cover image |
| `SB_UPLOAD_MAX_FILES` | 500 | Files per session |
| `SB_UPLOAD_MAX_SESSIONS_PER_USER` | 5 | Open sessions per user |
| `SB_UPLOAD_MAX_PARALLEL_PER_USER` / `_GLOBAL` | 3 / 8 | Concurrent part `PUT`s |
| `SB_UPLOAD_SESSION_TTL_HOURS` | 48 | Idle expiry of an open session |
| `SB_UPLOAD_HISTORY_DAYS` | 30 | How long finished sessions are kept |
| `SB_UPLOAD_STAGING_PREFIX` | `incoming/` | Staging prefix in every library bucket; reserved |
| `SB_UPLOAD_JANITOR_CRON` | `*/15 * * * *` | Janitor schedule |
| `SB_USER_LIBRARY_BUCKET` | media bucket | Bucket for user-created libraries (same endpoint and credentials unless `SB_UPLOADS_S3_*` is set) |
| `SB_UPLOADS_S3_ACCESS_KEY_ID`, `SB_UPLOADS_S3_SECRET_ACCESS_KEY` | unset | Optional. Set both or neither. A separate key for uploads into `SB_USER_LIBRARY_BUCKET`, which must then be set and differ from the media bucket. That bucket stays writable through this key even with `SB_S3_READ_ONLY=true`; writes are limited to the user-library and staging prefixes of that one bucket. |
| `SB_UPLOADS_S3_ENDPOINT`, `SB_UPLOADS_S3_REGION`, `SB_UPLOADS_S3_FORCE_PATH_STYLE` | media values | Optional. Where the user-library bucket lives. Needs the key pair above (an endpoint without keys is a config error). |
| `SB_USER_LIBRARY_PREFIX` | unset | Root for user libraries (`users/`). Unset: users cannot create libraries |

Invalid values stop startup with the variable name. The staging prefix and the user-library prefix may not
overlap when they share a bucket, the user-library prefix may not overlap the backup prefix, and neither may
start with `_system/`. A library whose prefix overlaps staging or the user root gets a startup warning and is
refused for uploads until an admin fixes the prefix. User libraries live under
`<SB_USER_LIBRARY_PREFIX><userId>/<libraryId>/`; the bucket is stored on each library, so changing the setting
later affects only new libraries.

### Quotas

Allowances start at **zero for everyone**, including existing library admins: upgrading grants no upload
power. A server admin sets `maxStorageBytes` and `maxLibraries` per user (Admin screen, invite, or
`soundbucket user quota`). Uploading needs the right (admin, library admin or `can_upload`) **and** room.
Storage used is the sum of the upload ledger (`uploaded_objects`) plus the saved podcast episodes of feeds the user
added (`podcasts.added_by`, see [Podcast libraries](#podcast-libraries)), not a scan result. Declared sizes are
checked at session start (together with what other open sessions reserve), actual sizes at commit, per user,
in order. Lowering a limit blocks new uploads and commits only; nothing is deleted. Server admins have no
limits but their uploads are ledgered. The ledger has no foreign key to libraries on purpose: deleting a
library never touches bucket objects and never frees quota. Quota is freed when the uploader (or a library
admin, or an admin) deletes the upload, when a scan that covers it sees the object gone, or by the weekly
reconcile (`soundbucket uploads reconcile`).

The Library tab's **Storage** section (for anyone with a library or an allowance) reads `GET /api/storage/summary`,
which sums the `files` table per library (no bucket listing). It shows each reachable library's size, the total across
all libraries for server admins, and the caller's own allowance bar. Users with no allowance see no allowance bar.

### The read-only interaction

With `SB_S3_READ_ONLY=true` (for example the test instance with a read-only bucket key) uploads, user library
creation and deletes are refused with `409 storage_read_only` **before any database or bucket write**, the
janitor does not run, and reads work as before. The S3 read-only guard is the second line of
defence. When writable, a separate `uploads` S3 client (metrics label `client="uploads"`) is the only one that
ever writes media objects, and its write-scope guard allows only: multipart commands on the staging prefix;
`CopyObject` from staging into an existing non-podcast library prefix of the same bucket; `DeleteObject` under
staging or a library prefix (the service additionally requires a live ledger row); and `DeleteObjects` of at most
1000 plain keys that are each under the prefix of an existing library (library purge, below; never staging,
never `_system/`, no version ids). Everything else
(`PutObject`, bucket-level calls, anything under `_system/`, keys with `..`, `//` or NUL) is
refused and counted as `sb_s3_requests_total{client="uploads",outcome="refused"}`; a refusal means a bug and
is logged at `error`.

### Deleting a library: remove, or delete the files too

The delete prompt (Admin tab for server admins; the routes also serve a user's own library) has two choices.

- **Remove from SoundBucket** deletes the library's database rows. No bucket object is read, written or deleted, and
  uploaded objects keep counting against their uploaders until a scan or `soundbucket uploads reconcile` frees them.
- **Delete files too (purge)** deletes the library's files from storage, then the library. It is offered only when
  storage is writable (not `SB_S3_READ_ONLY`) and the library's prefix is inside a write scope. When it is not, the
  prompt shows the option disabled with the reason. Both choices need the library's name typed; a purge also needs
  the "I understand the files will be permanently deleted from storage" tick, and shows the number and total size
  of the objects it will delete. Drive libraries get only **Remove from SoundBucket**: their files stay in the owner's
  Google Drive, and purge is never offered for them.

Removing a library an admin created (either choice) also deletes every member's progress, bookmarks, likes and
playlist entries for it; play history is kept. Before that, the server writes a local snapshot of the database to
`data/backups/pre-library-delete-<timestamp>.sqlite` (the newest three are kept). If the snapshot cannot be written,
for example because the disk is full, the library is not deleted. To undo a mistaken delete, restore that snapshot
like a pre-migration snapshot (see [Rollback](#rollback-manual)); anything written after it is lost.

The snapshot is a `VACUUM INTO` that runs on the server's main thread, because the library delete is synchronous in
every caller. While it runs (under a second for a few hundred MB on NVMe, several seconds on slow block storage) the
server answers nothing, including streams and `/healthz`. Library deletes are rare admin actions, so this was accepted;
keep the probe timeouts above that. Together with the three `pre-migrate-*` snapshots, up to about six copies of the
database can sit in `data/backups`, so size the data volume for roughly six times the database file.

A purge deletes only objects SoundBucket has a row for: the library's `files` rows (including podcast preserved
copies) and its live upload-ledger rows, and of those only keys under the library's prefix. It does not list the
bucket, so an object SoundBucket never recorded (a file added by hand after the last scan, a sidecar the scanner
ignores) is left behind. To empty the folder, rescan first so everything present is recorded, then purge.

When it refuses (`409`): storage is read-only (`storage_read_only`); the prefix overlaps another library, in either
direction, in the same bucket (`purge_prefix_overlap`); the prefix overlaps the backups prefix, the upload staging
prefix, the user-library root (for an admin-created library) or `_system/` (`purge_not_writable`); an upload into the
library is still open (`purge_uploads_active`). Nothing is written before a refusal.

How it runs: a background job in the server process, in `DeleteObjects` batches of up to 1000 keys with up to three
attempts per batch. The web prompt polls `GET /api/library-purges/:jobId`. Rows are removed only after their objects are
gone, and the library row last. If some objects cannot be deleted (permissions, a flaky network, a restart) the
library stays and is shown as `purge_failed` with the number of files and bytes still in storage; open the delete
prompt again and choose **Delete files too** to retry just what is left. Check the bucket key has
`s3:DeleteObject` (the same permission upload deletes need; `DeleteObjects` is authorised by it). The audit log gets
`library.purge` (who, which library, counts) or `library.purge_failed`. Quota: purged uploaded bytes are released
from their uploaders at once, and purged podcast copies stop counting against the person who added the feed.

### Bucket permissions

The key needs `s3:GetObject`, `s3:ListBucket`, `s3:PutObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload`,
`s3:ListMultipartUploadParts` and `s3:ListBucketMultipartUploads` on the library prefixes and the staging
prefix, and nothing on `_system/` beyond what backups already need. Keep a read-only key for instances that must
not write.

### Bucket lifecycle rule (advisory)

SoundBucket never changes bucket configuration. As a second line of defence you can add this rule yourself
(for example with `s3cmd` or `aws s3api put-bucket-lifecycle-configuration`); the janitor is the real cleanup:

```json
{ "Rules": [
  { "ID": "sb-expire-staging", "Status": "Enabled", "Filter": { "Prefix": "incoming/" },
    "Expiration": { "Days": 7 },
    "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 } }
] }
```

`GET /api/admin/uploads` reports whether the bucket has lifecycle rules (`rules`, `none`, `unsupported`).

### Janitor

Every `SB_UPLOAD_JANITOR_CRON` (skipped when read-only): expires idle open sessions (aborts their multipart
uploads, frees the reservation); deletes staged objects left by finished files and orphans older than the
session TTL; at startup and then at most daily aborts orphan multipart uploads older than the TTL; deletes
finished sessions older than `SB_UPLOAD_HISTORY_DAYS`; weekly reconciles the ledger. Entries younger than the
TTL with no matching record are never touched.

### Reverse proxy and Cloudflare

- Allow request bodies of one chunk: `client_max_body_size 100m;` (nginx, Nginx Proxy Manager) or
  `nginx.ingress.kubernetes.io/proxy-body-size: 100m` (ingress-nginx).
- Do **not** buffer request bodies (`proxy_request_buffering off;`), or the proxy spools the whole chunk first.
- Give uploads a read timeout of a few minutes for slow phone uplinks. On slow links lower
  `SB_UPLOAD_CHUNK_BYTES`.
- Cloudflare: bodies are limited to 100 MB, so keep chunks at or below 95 MiB (enforced). `complete` returns
  at once, so the 100 s origin timeout does not apply to the copy.

### Upload metrics

`sb_uploads_total{outcome}`, `sb_upload_files_total{outcome}`, `sb_upload_parts_total{outcome}`,
`sb_upload_bytes_total`, `sb_upload_parts_active`, `sb_upload_sessions_open`, `sb_upload_commit_duration_seconds`,
`sb_upload_quota_refusals_total{when}`, `sb_uploaded_bytes`, `sb_upload_janitor_total{result}`,
`sb_user_libraries_created_total`, `sb_uploaded_deletes_total`, and the existing `sb_s3_requests_total` with
`client="uploads"`. No label holds a name, key, bucket or user. Audit events: `upload.complete`, `upload.delete`,
`upload.abort_admin`, `library.purge`, `library.purge_failed`.

### Troubleshooting

- **`409 storage_read_only`**: `SB_S3_READ_ONLY=true`. Use a writable key to upload.
- **Parts fail with 413 or never arrive**: the proxy body limit is below the chunk size, or the proxy buffers.
- **`502 storage_error`**: the bucket key lacks a permission above; check the logs.
- **A file is `destination_exists`**: a file with that name is already in the folder; rename and upload again.
- **Quota seems stuck**: an object removed outside SoundBucket frees quota at the next scan covering it (every
  6 h by default); a deleted library's leftovers free at `soundbucket uploads reconcile`.
- **Staging leftovers**: the janitor removes them; `incoming/` should be empty when nothing is uploading.
- Deleting an admin-created or user **music** library that has scanned albums can fail with a database
  constraint error (a phase 3 issue with artist cascade order, unrelated to uploads); book libraries are fine.

### Known limits

PWA path only (no presigned multipart for the native app yet); a file is at most `SB_UPLOAD_MAX_FILE_BYTES`
and never above 5 GiB (single `CopyObject`); no overwrite, replace, rename or move of uploaded content, no
dedupe, no tag editing; a closed tab stops uploading and the session resumes when the files are chosen again;
placement comes from hints and tags only; staging uses temporary extra storage; quota is bytes SoundBucket
published, refreshed from scans; after restoring a backup, objects uploaded since it are in the bucket but not in
the ledger and count against nobody; a writer outside SoundBucket creating the same key within milliseconds
of a commit can lose a race; owners can delete their library (and purge its files) but cannot share it, library
names are global, a purge deletes only objects SoundBucket recorded, podcast
libraries cannot be uploaded to, there is no per-library quota.

## Bandwidth per user

Admins see bandwidth used per account and overall in **Admin → Bandwidth** (`GET /api/admin/usage`). Only server
admins can read it. Totals are by UTC day and kept in the `usage_daily` table.

**Measured exactly** (bytes written to the client by the server, counted by a pass-through meter that leaves
back-pressure, `Range` and aborts alone; an aborted response counts what was sent):

| Source | What |
| --- | --- |
| `stream_proxied` | Google Drive playback, which streams through the server. |
| `download` | The offline download proxy (books, tracks, episode copies) and episode downloads (`dl`/`bg`/`audio`). |
| `podcast_proxy` | Episode playback relayed by the server: the enclosure proxy and a preserved copy played through the proxy. |

**Estimated** (`stream_estimated`): S3 books, music and preserved episodes play straight from the bucket through a
presigned URL, so the server never sees those bytes. They are estimated from listening time:

- Books and episodes: when a progress write moves the position forward by Δ ms, with `0 < Δ ≤ min(2 × wall-clock
  time since the previous accepted write of that item, 15 minutes)`, Δ × the bytes per ms of the file at that
  position (file size ÷ duration, else the whole item's). Seeks, backward moves, stale writes and an item's first
  write add nothing. Times are the client's `clientUpdatedAt`, which the server already clamps.
- Music: a recorded play adds `listenedMs` × the track file's bytes per ms.
- Only S3 libraries (Drive is measured exactly). Only when the client says it streamed: the web player sends
  `streamed: false` while playing a downloaded copy. Old clients that send nothing count as streaming.
- Podcasts in "stream" mode that play from the publisher are not our bandwidth and are never counted. An episode
  counts only if it has a preserved copy in the bucket.

Estimated bytes are an approximation, not an invoice: variable bitrate, buffering ahead and playback speed shift the real figure.

Increments are kept in memory and written (added to the stored row) every 30 seconds and at shutdown, so a hard
kill loses at most the last 30 seconds. Rows older than **400 days** are deleted once a day. Deleting an account
deletes its rows. Per-user numbers are never logged above debug level, and the metric
`sb_served_bytes_total{source}` carries no user labels. Back up and restore carry the table like any other.

## Health and metrics

### Endpoints

| Endpoint | Auth | Response |
| --- | --- | --- |
| `GET /healthz` | none | `200 {"status":"ok"}`. Liveness only. It checks no dependencies. |
| `GET /readyz` | none for the status; bearer token for the detail | `200` or `503`. The body is the status only, unless the `SB_METRICS_TOKEN` bearer is sent. See below. |
| `GET /metrics` | bearer token, only if `SB_METRICS_TOKEN` is set | Prometheus text format. |
| `GET /api/version` | none | The version only. |

All four send `Cache-Control: no-store`.

### Readiness

Without a token, `/readyz` returns only the status, plus the names of any failing checks (no detail). The HTTP code is the same, so probes and health checks need nothing else:

```json
{ "status": "degraded", "failing": ["backups"] }
```

To read the full report, set `SB_METRICS_TOKEN` and send `Authorization: Bearer <token>` (for example `curl -s -H "Authorization: Bearer $SB_METRICS_TOKEN" http://localhost:8080/readyz`). With no token configured, the detail is not available over HTTP; read the logs and metrics instead. The full report is a JSON body:

```json
{
  "status": "ok",
  "checks": {
    "db":      { "ok": true, "required": true,  "detail": "database writable" },
    "storage": { "ok": true, "required": false, "detail": "media bucket reachable" },
    "ffprobe": { "ok": true, "required": true,  "detail": "ffprobe version ..." },
    "backups": { "ok": true, "required": false, "detail": "newest backup 2.1h old" }
  }
}
```

The four checks:

| Check | Required | What it tests |
| --- | --- | --- |
| `db` | yes | The database answers and can take a write lock. |
| `ffprobe` | yes | `ffprobe -version` worked at startup. |
| `storage` | no | `HeadBucket` on the media bucket. It times out after 5 seconds. The result is cached for 30 seconds. |
| `backups` | no | Fails if the newest backup is older than twice `SB_BACKUP_MAX_AGE_HOURS`, if no backup exists, or if the last verify failed. Cached for 60 seconds. |

The status is one of three values:

- `ok`: every check passes.
- `degraded`: a check that is not required fails. The HTTP code is still `200`.
- `unavailable`: a required check fails. The HTTP code is `503`.

A bucket outage or a stale backup gives `degraded` with HTTP `200`, and the server stays in service. To alert on these, read the JSON or use the metrics, not the HTTP code alone.

The compose file runs a health check against `/readyz`. Docker marks the container unhealthy when it fails but does not restart it.

### Metrics

| Metric | Type | Meaning |
| --- | --- | --- |
| `sb_build_info{version,node}` | gauge | Always `1`. Shows the build. |
| `sb_http_request_duration_seconds{method,route,status}` | histogram | Request time. `route` is the route template, not the raw URL. |
| `sb_s3_requests_total{client,op,outcome}` | counter | S3 requests by client, operation and outcome. |
| `sb_s3_read_only` | gauge | `1` when `SB_S3_READ_ONLY=true`. |
| `sb_backup_last_success_timestamp_seconds` | gauge | Unix time of the last successful backup. Reads `0` until the first backup. |
| `sb_backup_last_size_bytes` | gauge | Size of the last successful backup. |
| `sb_backup_failures_total{kind}` | counter | Failures by kind: `backup`, `verify`, `prune`, `scheduler` or `podcasts` (a scheduled podcast pass failed). |
| `sb_backup_duration_seconds` | histogram | Wall time of one backup. |
| `sb_backup_shrink_total{table}` | counter | Backups where a watched table shrank sharply since the last healthy backup (pruning was skipped). Investigate any increase. |
| `sb_backup_last_verify_ok` | gauge | `1` if the last verify passed, `0` if it failed. |
| `sb_backup_last_verify_timestamp_seconds` | gauge | Unix time of the last verify. |
| `sb_db_size_bytes` | gauge | Size of the database and its WAL file. |
| `sb_process_errors_total` | counter | Unhandled promise rejections and uncaught exceptions, by `kind`. Any increase is a bug: see [Startup and shutdown](#startup-and-shutdown). |
| `sb_auth_logins_total{outcome}` | counter | Login attempts by outcome, such as `ok`, `invalid_credentials`, `mfa_required`, `mfa_failed`, `rate_limited`. |
| `sb_auth_rate_limited_total{scope}` | counter | Requests refused by a rate limiter, by scope. |
| `sb_sessions_active` | gauge | Live sessions. |
| `sb_housekeeping_failures_total` | counter | Failed runs of the daily housekeeping job. |
| `sb_scan_runs_total{library,outcome}` | counter | Scans by outcome, `ok` or `failed`. `library` is the library id. |
| `sb_scan_duration_seconds{library}` | histogram | Scan time. Buckets 1, 5, 15, 60, 180, 600, 1800 seconds. |
| `sb_scan_running` | gauge | `1` while a scan runs. |
| `sb_scan_last_success_timestamp_seconds{library}` | gauge | Unix time of the last successful scan. |
| `sb_scan_objects_listed{library}` | gauge | Objects listed by the last scan. |
| `sb_scan_files_total{outcome}` | counter | Files seen: `new`, `changed`, `unchanged`, `missing`, `probe_failed`, `purged`, and for music `relinked_file`. |
| `sb_scan_relinked_total` | counter | Books (and music albums) re-linked after a rename or move. |
| `sb_probe_duration_seconds{tool}` | histogram | `ffprobe` and `ffmpeg` run time. |
| `sb_items{library,kind}` | gauge | Visible items. `kind` is `book`, `sermon`, `album` (visible albums) or `podcast` (shows). Read from the database at scrape time. |
| `sb_tracks{library}` | gauge | Visible music tracks per library. Read at scrape time. |
| `sb_musicbrainz_requests_total{host,outcome}` | counter | Enrichment requests. `host` is `musicbrainz` or `coverart`. `outcome` is `ok`, `not_found`, `throttled` or `error`. Stays at zero while enrichment is off. |
| `sb_musicbrainz_albums_total{result}` | counter | Albums handled by an enrichment pass: `matched`, `nomatch` or `error`. |
| `sb_musicbrainz_genres_total{source}` | counter | Genre lookups: `release_group`, `artist`, `none` (neither had genres) or `error` (retried by a later pass). |
| `sb_musicbrainz_pending` | gauge | Albums waiting for enrichment. Read at scrape time. It counts pending albums even while enrichment is off. |
| `sb_plays_total` | counter | Track plays recorded in the play history. A replayed play is not counted. |
| `sb_shares_created_total` | counter | Snippet share links created. |
| `sb_share_plays_total` | counter | Plays of shared clips (a request from byte 0, once per link and address per 10 minutes). |
| `sb_share_clip_builds_total{result}` | counter | Clip builds by result: `ok`, `source_unavailable`, `unsupported_audio`, `too_large`, `build_failed`, and `busy` (refused, the queue was full). |
| `sb_playlists` | gauge | Playlists, all users. Read at scrape time. |
| `sb_files_missing{library}` | gauge | Files with `missing_since` set. Read at scrape time. |
| `sb_stream_urls_issued_total` | counter | Presigned stream URLs handed out. |
| `sb_downloads_active`, `sb_download_bytes_total` | gauge, counter | Download proxy streams and bytes. |
| `sb_served_bytes_total{source}` | counter | Bytes served to listeners by `source`: `stream_proxied`, `download`, `podcast_proxy` (measured) and `stream_estimated` (derived from listening time). No user labels. See "Bandwidth per user". |
| `sb_progress_writes_total{result}` | counter | Progress writes, `applied` or `stale`. Book and episode progress both count. |
| `sb_podcast_polls_total{outcome}` | counter | Feed polls: `ok`, `not_modified`, `error`, `blocked`, `gone`. |
| `sb_podcast_poll_duration_seconds` | histogram | Time to poll one feed. |
| `sb_podcast_feed_elements` | histogram | XML elements in each parsed feed. |
| `sb_podcast_feed_parse_seconds` | histogram | Parse time of each feed (blocks the event loop). |
| `sb_podcast_guid_churn_total` | counter | Refreshes of a preserve feed whose new episodes were held back because most of the feed changed at once (a host that rewrote its GUIDs). The rows are added; nothing is downloaded until someone queues them. |
| `sb_podcast_feeds{status}` | gauge | Shows by feed status: `ok`, `error`, `gone`, `pending`. Read at scrape time. |
| `sb_podcast_episodes` | gauge | Episodes known. Read at scrape time. |
| `sb_podcast_new_episodes_total` | counter | New episodes found by polls and adds. |
| `sb_podcast_fetch_total{purpose,outcome}` | counter | Outbound fetches. `purpose`: `poll`, `cover`, `play`, `download`, `preserve`, `extract`, `search`. `outcome`: `ok`, `blocked`, `timeout`, `too_large`, `upstream_4xx`, `upstream_5xx`, `error`. |
| `sb_podcast_fetch_bytes_total{purpose}` | counter | Body bytes read from publishers. |
| `sb_podcast_ssrf_blocked_total{stage}` | counter | Requests refused by the address policy. `stage`: `url`, `port`, `dns`, `redirect`. A spike is worth an alert. |
| `sb_podcast_preserve_total{outcome}` | counter | Copies made to the bucket: `ok`, `failed`, `too_large`, `not_audio`, `read_only`, `unsupported_audio_codec`. |
| `sb_podcast_preserve_pending` | gauge | Episodes queued or running for a copy. Read at scrape time. |
| `sb_podcast_retention_deleted_total` | counter | Stored copies deleted by retention. |
| `sb_podcast_audio_cache_bytes` | gauge | Size of the audio cache. |
| `sb_podcast_search_total{outcome}` | counter | Directory searches: `ok`, `cached`, `throttled`, `error`. |
| `sb_episode_streams_total{source}` | counter | Episode stream sources handed out: `presigned`, `direct`, `proxy`. |
| `sb_client_errors_total{kind}` | counter | Client error reports accepted (`POST /api/client-errors`), by `kind`: `error`, `unhandledrejection`, `download`, `playback`, `serviceworker`. A jump after a release usually means a broken build or a browser quirk. See "Logs". |

The endpoint also includes the default Node.js process metrics.

### Prometheus

```yaml
scrape_configs:
  - job_name: soundbucket
    metrics_path: /metrics
    static_configs:
      - targets: ["soundbucket:8080"]
    # Only if SB_METRICS_TOKEN is set:
    # authorization:
    #   credentials_file: /etc/prometheus/soundbucket-token
```

Useful alert expressions:

```promql
sb_backup_last_verify_ok == 0
time() - sb_backup_last_success_timestamp_seconds > 13 * 3600
increase(sb_backup_failures_total[1h]) > 0
```

The second rule fires when the last backup is over 13 hours old, a little over one default backup interval. Adjust it if you change `SB_BACKUP_CRON`.

Do not expose `/metrics` to the internet. Keep it on your internal network, or set `SB_METRICS_TOKEN` and still block it at the proxy.

### Logs

The server writes one JSON object per line to stdout.

**Request lines** (`"msg":"request"`, one per request): `method`, `route` (the route template, or `unmatched`), `status`, `ms`, `ip`, `user` (the signed-in user's id; left out when signed out) and `device` (a short label such as `Android Chrome 130` or `iPhone Safari 26`, derived from the User-Agent; the raw User-Agent is never logged). For an `unmatched` route the line also has `path`: the requested path without its query string, cut to 200 characters. The secret last segment of `/reset/<token>`, `/invite/<code>` and `/s/<token>` is logged as `[redacted]`; a reverse proxy's own access log, if enabled, still sees the full path. Health and metrics requests (`/healthz`, `/readyz`, `/metrics`) are logged at `debug` level.

**Client error lines** (`"msg":"client error"`, level `warn`): failures the app reports about itself, such as a download that failed on a phone, a playback error or an uncaught exception. The `clientError` object holds `kind`, `message`, `stack`, `page` (path only), `appVersion` and a small `context`; `user` and `device` say who and on what. Query strings, bearer tokens and presigned-URL parameters are removed before the line is written. Nothing is stored in the database, and the metric `sb_client_errors_total{kind}` counts them. The endpoint is rate limited (30 per 10 minutes per session, or per IP when signed out), so a broken client cannot flood the log.

**Playback reports** are client error lines with `kind` `playback`. They say why music stopped, and several are normal. Their `context` carries `repeat` (`off`, `all` or `one`), `shuffle`, `source` (`download` or `stream`), `positionMs`, `durationMs` and `contextSize`, plus the fields named below:

| Message | What it means for a music stop |
|---|---|
| `Music page closed while playing` | The page was hidden or closed during playback. `visibility` and `persisted` say how. The stop came from the page going away (the app was closed, or the system shut the page down), not from a playback fault. Locking the phone does not send it. |
| `Music track skipped after playback errors` | A track failed after its retries and was skipped. Downloaded tracks are retried too. `mediaCode` is the browser's media error code: 1 aborted, 2 network, 3 decode, 4 source not supported, or `null`. |
| `Playback failed: Can't play. Check your connection.` | Three tracks in a row failed, so playback stopped with an error. The only report that ends music on a fault. |
| `Music play() was blocked` | The browser refused to start playback (its autoplay rules) after the listener asked for it. Usually the app resumed without a tap. |
| `Music stopped at the end of the context` | The last track ended with repeat `off`. Normal. If the listener expected music to keep going, check `repeat` here. |
| `Music session restored after the page closed mid-play` | A cold start brought back the track that was playing when the page closed, paused at `positionMs`. `ageMs` is how long ago it was saved. Read it with the page-closed report. If this line comes without one, the system killed the page outright (no page-hide event), as Android can under battery restrictions. |

The app sends a playback report only while online, the same message at most once a minute per page load, and at most 25 reports per page load. A missing line therefore does not prove that nothing happened.

On a Docker host:

```sh
docker compose logs -f soundbucket
```

The shipped compose files rotate the log (`json-file`, 10 MB, 5 files). On Kubernetes the lines go to stdout and whatever collects pod logs picks them up. With Loki, for example:

```logql
{namespace="soundbucket"} |= "client error"
{namespace="soundbucket"} | json | status >= 500
```

With plain Docker, the same filters work with `docker compose logs soundbucket | grep '"client error"'` and `jq 'select(.status >= 500)'`.

The `config check` command prints secrets as `[redacted]`. Still, do not paste your `.env` into a ticket or a chat.

## Reverse proxy

Put SoundBucket at the root of its own hostname. It does not work under a sub-path.

### Settings that matter

- `SB_PUBLIC_URL`: the public `https://` address that users open.
- `SB_TRUSTED_PROXIES`: the address of your proxy, or the subnet of the Docker network it sits on. Trust only what you need. Never list `0.0.0.0/0`.
- `SB_CLIENT_IP_HEADER`: see the sections below.

SoundBucket reads the client IP only from a trusted peer. Login rate limits depend on this. If the IP is wrong, one attacker can lock out every user.

### Nginx Proxy Manager

1. Put NPM and SoundBucket on the same Docker network, so NPM can reach `soundbucket:8080`.
2. Create a proxy host for your hostname. Forward to `http://soundbucket:8080`. Turn on SSL and force HTTPS.
3. In `.env`:

   ```sh
   SB_PUBLIC_URL=https://sb.example.com
   SB_TRUSTED_PROXIES=<NPM's address or the network subnet>
   # Leave SB_CLIENT_IP_HEADER empty. NPM sends X-Forwarded-For, and the
   # server reads it from a trusted proxy.
   ```

4. Restart: `docker compose up -d`.
5. Check the `ip` field. See [Check the client IP](#check-the-client-ip).

### Cloudflare Tunnel

A tunnel needs no inbound ports. [SETUP.md](SETUP.md#cloudflare) has a `cloudflared` service you can copy into your compose file. Point the tunnel's public hostname at `http://soundbucket:8080`.

In `.env`:

```sh
SB_PUBLIC_URL=https://sb.example.com
SB_CLIENT_IP_HEADER=cf-connecting-ip
SB_TRUSTED_PROXIES=<cloudflared's address or the compose network subnet>
```

The peer that connects is `cloudflared`, not Cloudflare's edge, so do not list Cloudflare's IP ranges. The header is ignored from any other peer.

### Cloudflare proxy, with NPM behind it

If Cloudflare proxies the hostname to NPM, NPM is the peer. Nginx forwards request headers by default, so `cf-connecting-ip` reaches SoundBucket. Set:

```sh
SB_CLIENT_IP_HEADER=cf-connecting-ip
SB_TRUSTED_PROXIES=<NPM's address>
```

### Check the client IP

After you change the proxy settings, make one request through the proxy. Then check the log:

```sh
docker compose logs soundbucket | grep '"route"' | tail -5
```

The `ip` field must show the real client address. If every request shows the proxy's address, the trusted proxy list is wrong. If every request shows the same internal address, see [Troubleshooting](#troubleshooting).

### Body and timeout limits

| Layer | Limit | What to do |
| --- | --- | --- |
| SoundBucket, most routes | No body limit is set in the server code, so Fastify's default of 1 MiB applies. | These routes take small JSON bodies only. |
| SoundBucket, upload parts (`PUT /api/uploads/:id/files/:fileId/parts/:n`) | The body limit is the session's chunk size: `SB_UPLOAD_CHUNK_BYTES`, default 50 MiB, allowed 5 to 95 MiB. A part must carry a `Content-Length` header, or the server answers `400 bad_part_size`. The body is streamed, not buffered. | Keep the proxy's body limit above the chunk size (see the Nginx and Cloudflare rows). A file is at most `SB_UPLOAD_MAX_FILE_BYTES` (default 4 GiB, never above 5 GiB). |
| Cloudflare (Free and Pro) | 100 MB per request body. | Upload large files in chunks. Never send a whole file in one request. The PWA uses 50 MB chunks by default. |
| Cloudflare | About 100 seconds to the first byte, then HTTP 524. | Long work runs as background jobs (for example upload `complete`, which returns `202` at once). Adding a podcast is the one request that may take up to 15 seconds. |
| Nginx (NPM) | `client_max_body_size` defaults to 1 MB. | In the proxy host's advanced settings, add `client_max_body_size 100m;` if clients send bigger bodies. |
| Nginx (NPM) | `proxy_read_timeout` defaults to 60 seconds. | Raise it in the advanced settings if a route answers slowly, for example `proxy_read_timeout 300s;`. |

Nginx values are its defaults. They are not set in this repository.

Cloudflare must not cache the API. Every `/api/*` response sends `Cache-Control: no-store`. Do not add cache rules for `/api/*`.

## Troubleshooting

**The container exits right away with code 2.**
The configuration is invalid. Read the log, which lists each problem:

```sh
docker compose logs soundbucket
docker compose run --rm soundbucket config check
```

**The container keeps restarting.**
Compose restarts the container when it exits with an error. Stop it while you fix the cause:

```sh
docker compose stop soundbucket
docker compose logs --tail 100 soundbucket
```

A common cause is auto-restore finding backups but none that verify. See [Restore B](#b-rebuild-on-a-new-host-or-after-losing-the-disk).

**`/readyz` returns `503`.**
A required check failed. Read the checks (the `failing` list names them; send the `SB_METRICS_TOKEN` bearer for the detail):

```sh
curl -s -H "Authorization: Bearer $SB_METRICS_TOKEN" http://localhost:8080/readyz
```

- `db` fails: the database is not writable. Check that `./data` is owned by uid 1000, and that the disk is not full.
- `ffprobe` fails: `ffprobe` is missing. This only happens when you run without the container.

**`/readyz` returns `200` but `"status": "degraded"`.**

- `storage` fails: the media bucket is unreachable, or the endpoint or keys are wrong. Run:

  ```sh
  docker compose run --rm soundbucket storage check
  ```

- `backups` fails: the newest backup is too old, or the last verify failed. Run `backup list` and `backup verify`.

**The setup token is not in the log.**
Setup is already done, so a user exists. Check with `user list`. To add an admin, use `user create --admin`.

**`/api/setup` returns `409` (`setup_complete`) or `403` (`invalid_setup_token`).**
A user already exists, or the token is wrong or was replaced. Use the last `FIRST-RUN` line in the log, or run `setup-token`.

**Logins return `429` with `Retry-After`.**
The rate limit is in memory. Wait for `Retry-After`. Restarting the container also clears the limits. If every client shows the same `ip`, fix the proxy settings first. Anyone who knows a username can pause password sign-in for it (`login_account`, 20 wrong passwords per 10 minutes from any addresses); the pause does not apply at an address where that member already has a live session, and passkey sign-in is never paused, so suggest a passkey to members who are targeted. If an admin is locked out, reset the password from the CLI. It prints a one-time link:

```sh
docker compose exec soundbucket node dist/index.js user reset-password <username>
```

**A TOTP code is rejected and the log says `TOTP secret cannot be decrypted`.**
`SB_SECRET_KEY` has changed. Put the old key back in `.env`. If you cannot, reset 2FA for each user with `user reset-totp`.

**Backups do not appear in the bucket.**

- Run `config check` and read the warnings.
- Run `backup create` and read the error.
- Check that the backup bucket exists, and that the access key can write to it.
- Check `sb_backup_failures_total` in the metrics.

**Backups go to local disk, not S3.**
The log says `Backups are stored locally only`. Either `SB_BACKUP_TARGET=local` is set, or `SB_S3_READ_ONLY=true` and the backup bucket is the media bucket. Set `SB_BACKUP_S3_BUCKET` to a separate bucket, or set the backup key pair.

**`restore` says `SoundBucket is running`.**
Stop the server first: `docker compose stop soundbucket`.

**`restore` says the database already exists.**
Add `--force` only if you mean to replace the database. The old files are moved aside, not deleted.

**`Permission denied` when the server writes to `/data`.**
The `./data` folder must belong to uid 1000:

```sh
sudo chown -R 1000:1000 data
```

Under rootless Podman, a bind mount needs `userns_mode: keep-id`, or `podman unshare chown 1000:1000 ./data`. See the [Rootless Podman note](SETUP.md#rootless-podman-note).

**The compose health check fails, but the app works.**
The compose health check calls `127.0.0.1:8080` directly. If you change `SB_PORT`, the check fails. Change the port in the `healthcheck` block of `docker-compose.yml` too.

**Podman reports `uv_thread_create`.**
Plain `docker run` through Podman can set a pids limit of 1. Pass `--pids-limit 2048`, or use `docker compose`. See the [Rootless Podman note](SETUP.md#rootless-podman-note).

**Adding a podcast fails with `feed_url_blocked`.**
The address, or a redirect target, is not public or not on port 80 or 443. That is the address policy. For a feed on your own
network, add its host to `SB_PODCAST_ALLOW_HOSTS` and restart, if you accept the risk. See [The outbound address policy](#the-outbound-address-policy).

**A podcast shows status `error` or `gone`.**
Managers can see the last error on the show. `error` is retried with growing delays (at most 24 hours). `gone` means the
publisher answered `410` and polling stopped. Check `sb_podcast_polls_total{outcome}`, and add the new address if the feed moved.

**Choosing `preserve` returns `409 bucket_read_only`.**
`SB_S3_READ_ONLY=true`. Use `stream` mode, or turn read-only mode off and give SoundBucket a writable key. See [Storage modes](#storage-modes).

**Backups run at the wrong time.**
Schedules use the server's local time. Set `TZ` on the container if you want another zone.

**Every client shows the same `ip`.**
The proxy is not trusted, or the header is wrong. Check `SB_TRUSTED_PROXIES`. See [Check the client IP](#check-the-client-ip).

**Cloudflare returns HTTP 524.**
Cloudflare did not get the first byte from the origin in about 100 seconds. Check that the server answers locally: `curl -s http://localhost:8080/healthz`.

## Startup and shutdown

Startup runs these steps in order:

1. Load and check the configuration. Print warnings.
2. Take the lock file, `data/soundbucket.lock`. A second server or a restore cannot run at the same time.
3. Delete leftover files in `data/tmp` from an interrupted backup, verify or restore.
4. If the database is missing and `SB_AUTO_RESTORE=true`, restore the newest valid backup.
5. Open the database. Take a pre-migration snapshot if needed. Run migrations.
6. Print the setup token, if there are no users.
7. Check `ffprobe`.
8. Start listening on `SB_HOST` and `SB_PORT`.
9. Start the schedules. Run the housekeeping job. Schedule the catch-up backup.

Shutdown on `SIGTERM` or `SIGINT`:

1. Stop the schedules.
2. Stop taking HTTP requests: new connections are refused and idle keep-alive connections are closed.
3. Refuse new backup work. Wait, all at the same time, for a running backup or verify, a running scan, upload commits,
   podcast copies and clip builds.
4. Close the connections that are still open, such as audio streams.
5. Write the bandwidth counters, checkpoint the WAL and close the database.
6. Release the lock and exit with code `0`.

The whole shutdown has one deadline, `SB_SHUTDOWN_DEADLINE_MS` (default 25 seconds). Step 3 gets that time minus a
few seconds kept for steps 4 to 6; work still running then is cut off and the log names it
(`shutdown deadline reached`). Keep the deadline below the stop grace period: Compose waits 30 seconds, the
Kubernetes manifest 45 seconds.

An uncaught exception logs `uncaught exception; shutting down`, runs this shutdown (at most 10 seconds) and exits
with code `1`. An unhandled promise rejection is logged (`unhandled promise rejection (kept running)`) and the server
keeps running. Both count in `sb_process_errors_total{kind="exception"|"rejection"}`; alert on any increase.

A second signal forces an exit. Use `docker compose stop`, not `kill -9`.

## Google Drive libraries

Phase 6: users attach a Google Drive folder as a library, using **their own Google account and Drive
storage**. Covers configuration, the three connection modes, admin setup for mode C, credentials at
rest, the per-user switch, Drive libraries, scanning, playback, uploads, sharing and the internal probe proxy.
The Picker import (Phase 6c, optional) is not built; see "Not built yet". Endpoints are in `API.md`, CLI commands in
`CLI.md`.

Nothing is enabled on upgrade. Set `SB_DRIVE_ENABLED=true` to turn it on.

### Who may use it

A user needs the **can connect Google Drive** flag, set by an admin: on the invite form (`canUseDrive`), when
creating a user, or later on the user's admin page (`PATCH /api/admin/users/:id`). Without it a user never sees
the connect option, even with `SB_DRIVE_ENABLED=true`. Admins always have it. The per-user cap on Drive libraries
(`maxDriveLibraries`, 0 to 50, empty = `SB_DRIVE_MAX_LIBRARIES_PER_USER`, default 3) is edited in the same place;
admins are unlimited. Drive libraries never count toward `max_libraries` or `max_storage_bytes`.

### Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_DRIVE_ENABLED` | `false` | Master switch. Off: connecting, creating Drive libraries and the OAuth callback answer `409 drive_disabled`; disconnect still works. |
| `SB_DRIVE_MODES` | `byo,service_account` | Comma list of `byo` (mode A), `service_account` (B), `server` (C). An unknown name is a startup error. |
| `SB_DRIVE_CLIENT_ID` / `SB_DRIVE_CLIENT_SECRET` | unset | Mode C only: the deployment's own OAuth client. Set both or neither. `server` in `SB_DRIVE_MODES` needs both. Keep them in a Secret. |
| `SB_DRIVE_APP_SCOPE` | `file` | Mode C scope: `file` (`drive.file`), `readonly` (`drive.readonly`) or `full` (`drive`). |
| `SB_DRIVE_BROAD_SCOPE_ACK` | `false` | Must be `true` for `readonly` or `full` (Google restricted scopes), or the server refuses to start. |
| `SB_DRIVE_MAX_LIBRARIES_PER_USER` | `3` (0 to 50) | Drive libraries per non-admin user. Overridable per user; admins are unlimited. |
| `SB_DRIVE_READ_ONLY` | `false` | Refuses every Drive write (uploads, folder creation, trash). Reads keep working. Separate from `SB_S3_READ_ONLY`. |
| `SB_DRIVE_ALLOW_SHARED_UPLOADS` | `false` | Lets an owner grant `canUpload` on a Drive library. Those uploads spend the **owner's** Google storage and quota. |
| `SB_DRIVE_RPS_PER_CREDENTIAL` | `8` (1 to 50) | Google calls per second per credential, burst 16. |
| `SB_DRIVE_MAX_STREAMS_PER_USER` | `6` (1 to 32) | Client playback streams per user (cache hits included). |
| `SB_DRIVE_MAX_STREAMS_PER_LIBRARY` | `4` (1 to 16) | Concurrent upstream reads per library. |
| `SB_DRIVE_MAX_STREAMS_GLOBAL` | `16` (1 to 128) | Concurrent upstream reads for the whole server. |
| `SB_DRIVE_CACHE_BYTES` | `2147483648` (2 GiB; `0` = off; max 1 TiB) | Cap of the block cache under `SB_DATA_DIR/cache/drive/`. |
| `SB_DRIVE_POLL_SECONDS` | `300` (`0`, or 60 to 86400) | Changes-feed poll per Drive library. `0` = manual rescan only. |
| `SB_DRIVE_FULL_SCAN_CRON` | `0 4 * * 0` | Weekly full re-listing of every Drive library (Sunday 04:00). |
| `SB_DRIVE_MAX_FILES` | `50000` (1 to 1000000) | A full run that finds more audio and image files than this fails and changes nothing. |
| `SB_DRIVE_PICKER_API_KEY` / `SB_DRIVE_PICKER_APP_ID` | unset | Read into the config and reported as `pickerAvailable`, but **no feature uses them yet** (Picker, not built). |

**Test bed only: Google endpoint overrides.** These exist so the local test bed (`testbed/`, see
[testbed/README.md](../testbed/README.md)) can point Drive at a fake Google. Never set them on a real server. Each
defaults to the real Google URL and, when set, must be an absolute `https` URL with no credentials, query or fragment
(anything else stops the server at startup). Any override logs a startup warning. The hosts of the token, revoke and
Drive URLs join the exact host allow-list of the Google client; it stays https-only, port 443 only.

| Variable | Default |
| --- | --- |
| `SB_GOOGLE_AUTH_URL` | `https://accounts.google.com/o/oauth2/v2/auth` (opened by the browser only, never fetched by the server) |
| `SB_GOOGLE_TOKEN_URL` | `https://oauth2.googleapis.com/token` (also the service-account JWT audience) |
| `SB_GOOGLE_REVOKE_URL` | `https://oauth2.googleapis.com/revoke` |
| `SB_GOOGLE_DRIVE_API_URL` | `https://www.googleapis.com/drive/v3` |
| `SB_GOOGLE_DRIVE_UPLOAD_URL` | `https://www.googleapis.com/upload/drive/v3` |
| `SB_GOOGLE_ALLOW_PRIVATE` | `false`. `true` lets only the overriding, non-Google hosts resolve to private addresses (the test bed's container network). Real Google hosts never get this exemption. Refused without an override. |

Also: `SB_PUBLIC_URL` should be `https` (or `http://localhost`) because Google rejects other redirect URIs; the
server only warns, so you can test. A `SB_DRIVE_APP_SCOPE` other than `file` without the ACK is a startup error.

At startup the log states the enabled modes, the server-app scope and the **redirect URI**
`<SB_PUBLIC_URL>/api/drive/oauth/callback`. Register exactly that URI in Google Cloud for modes A and C.

### The three modes

- **A, own OAuth client.** The user creates an OAuth client in their own Google Cloud project and gives
  SoundBucket the client id and secret. Scope `drive.readonly` (default) or `drive` (to upload later). Publish
  the app **In production**: in *Testing* status Google expires refresh tokens after 7 days (verify), which would
  silently break the library every week. The consent screen shows "Google hasn't verified this app" once; that is
  their own app.
- **B, service account.** No OAuth. The user uploads a service-account key and shares the Drive folder with the
  account's e-mail address. Access is limited to what was shared. A service account has no Drive storage of its
  own, so **writes work only inside a Shared Drive** (Google Workspace); a personal folder is read-only.
- **C, server-wide app.** The admin creates one Google app for the deployment. The default scope `drive.file` is
  the only one that avoids Google's security assessment; the cost is that SoundBucket only sees files **it
  created** (an app-created `SoundBucket` folder and uploads through SoundBucket). Music dropped into that folder
  with the Drive website is invisible to this client (verify). There is no shared SoundBucket-owned client id:
  each deployment runs its own app.

### Sign in with Google (recommended)

This is the easy way for your users. They click **Sign in with Google**, then click through their own Drive
folders to pick the one with their audio. No pasting links, no Cloud Console for them. You do the setup below
once. It takes about 20 minutes. The Console wording is as of 2026-11-23, and Google changes it often.

What you need first:

- A public `https` address for the server (`SB_PUBLIC_URL`), for example `https://soundbucket.example.com`.
- A Google account that can use the Google Cloud Console.

**Step 1: Project.** Open the [Google Cloud Console](https://console.cloud.google.com/). Use the same project as
your service account if you have one, or make a new one. In **APIs & Services → Library**, turn on the **Google Drive
API**.

**Step 2: Google Auth platform.** Open [Google Auth platform](https://console.cloud.google.com/auth/overview) and
click **Get started**. Fill in:

- App name: `SoundBucket`.
- User support email: your email.
- Audience: **External**.
- Contact email: your email.

**Step 3: Branding.** Open **Branding** and set:

- Application home page: your server's URL.
- Privacy policy and terms links: you may leave these blank. Google only needs them if you submit the app for
  verification, which you will not do.
- Authorized domains: the top domain of `SB_PUBLIC_URL`. For `soundbucket.example.com` enter `example.com`. You do
  not need to prove you own it in Search Console unless you submit for verification.

**Step 4: Publish the app.** Open [Audience](https://console.cloud.google.com/auth/audience) and click **Publish
app**. The page must say **In production**. If it says _Testing_, Google ends every connection after 7 days and your
users must reconnect each week.

**Step 5: Data Access.** Open [Data Access](https://console.cloud.google.com/auth/scopes) and add the scope
`https://www.googleapis.com/auth/drive`. Google may ask you to explain why. Say this: SoundBucket is a self-hosted
music player. It browses the folder the user chooses, streams the audio and uploads new files. `drive.file` cannot
see files the user already has in Drive, and `drive.readonly` cannot upload.

**Step 6: Client.** Open [Clients](https://console.cloud.google.com/auth/clients) and click **Create client**. Choose
**Web application**. Under **Authorized redirect URIs** add exactly:

```
<SB_PUBLIC_URL>/api/drive/oauth/callback
```

For the example above that is `https://soundbucket.example.com/api/drive/oauth/callback`. The server prints this
address in its startup log, and `GET /api/drive/status` returns it as `redirectUri`. Copy the client ID and client
secret Google shows you.

**Step 7: Server settings.** Set these and restart:

```
SB_DRIVE_ENABLED=true
SB_DRIVE_MODES=server,byo,service_account
SB_DRIVE_CLIENT_ID=<client id>
SB_DRIVE_CLIENT_SECRET=<client secret>
SB_DRIVE_APP_SCOPE=full
SB_DRIVE_BROAD_SCOPE_ACK=true
```

Keep the client secret in a secret store (a Docker secret, an `.env` file kept out of git, or a Kubernetes Secret),
never in a ConfigMap. `server` comes first in `SB_DRIVE_MODES` so the wizard lists **Sign in with Google** first. The
other two modes stay available. `SB_DRIVE_BROAD_SCOPE_ACK=true` says you know `drive` is a restricted Google scope and
the app is unverified. Without it the server refuses to start.

To check, sign in as a user who may connect Drive and open `GET /api/drive/status`. It shows
`serverApp: {available: true, scopeLevel: "write"}` and `browse: true`.

**What your users will see.**

- Google shows **"Google hasn't verified this app"** the first time. That is expected. They click **Advanced**, then
  **Go to SoundBucket**, then allow access.
- An unverified app is capped at **100 users, for the life of the app**. Each person who completes sign-in counts
  once, even if they disconnect later. Plan for that. If you need more, you must go through Google verification, which
  for the `drive` scope includes a paid yearly security assessment. This guide does not cover it.
- A user on a Google **Workspace** account may be blocked by their own Workspace admin. That admin can allow the app by
  trusting your client ID: Admin console → Security → Access and data control → API controls → Manage third-party app
  access (labels change; check). Tell them the client ID from Step 6.
- If everyone who will use the server is in one Workspace organization, you can pick **Internal** instead of
  **External** as the audience in Step 2. Then there is no warning screen and no 100-user cap. Only people in that
  organization can sign in.

**Reading the Drive.** With this setup SoundBucket can see the user's whole Drive but only reads the folder they
choose, plus the Shared drive list (one read-only call, `drives.list`). It never deletes files and never changes
sharing.

### Admin setup for mode C (the server's own app)

The step-by-step guide for the recommended setup (`SB_DRIVE_APP_SCOPE=full`) is "Sign in with Google (recommended)" above. This section is the
general checklist for any scope.

Only needed when `server` is in `SB_DRIVE_MODES`. Google renames Console pages often; the connect wizard's text (`apps/web/src/lib/drive/guides.ts`) is the same
checklist for users and must be checked against the live Console before release.

1. **Domain and pages.** Use a domain you can prove you own. A `*.ts.net` name is probably not accepted as an
   authorised domain, and redirect URIs must be `https` (or `localhost`), no bare IPs (verify). Publish a home page and
   a privacy policy that says what is stored (sealed credentials, no copies of audio). The template
   `docs/privacy-template.md` named in the spec is **not in the tree yet**.
2. **Project.** In Google Cloud Console create a project and enable the **Google Drive API**.
3. **Consent screen** (newer Consoles: Google Auth platform). User type **External**, app name `SoundBucket`, support
   email, authorised domain, home page and privacy policy URL.
4. **Scope.** Add the scope that matches `SB_DRIVE_APP_SCOPE`. `drive.file` is the default and needs no assessment.
   `drive.readonly` and `drive` are *restricted*: Google verification and an annual third-party security assessment
   (verify tier and cost), or the unverified-app warning and a 100-user cap (verify). Set
   `SB_DRIVE_BROAD_SCOPE_ACK=true` only after reading that.
5. **Publish.** Set Publishing status to **In production**. In Testing, Google expires refresh tokens after 7 days
   (verify), which silently breaks every connection weekly.
6. **Client.** Clients → Create client → **Web application**. Authorized redirect URI:
   `<SB_PUBLIC_URL>/api/drive/oauth/callback`, exactly (the startup log prints it).
7. **Configure.** Put `SB_DRIVE_CLIENT_ID` and `SB_DRIVE_CLIENT_SECRET` in the Secret (Docker secret, `.env` kept out
   of git, or the Kubernetes Secret; never the ConfigMap), add `server` to `SB_DRIVE_MODES`, restart.
8. **Check.** `GET /api/drive/status` shows `serverApp: {available: true, scopeLevel}` for a user who may connect.

Brand verification for `drive.file` is needed only if the unverified-app screen or the logo matters (verify). Each
deployment runs its own app (see mode C above).

### Credentials at rest

Client secrets, service-account keys and refresh tokens are sealed with AES-256-GCM under a key derived from
`SB_SECRET_KEY` with its own label (`soundbucket/v1/drive-credentials`), never the TOTP key. The additional
authenticated data binds each value to its credential row, its owner and its field, so a copied or edited row, or
swapped columns, cannot be decrypted. Access tokens live in memory only. There is no route, CLI command or screen
that returns a stored secret, and backups contain only the ciphertext. Logs redact every secret field and the
`Authorization` header; Google error bodies are never logged or returned (only mapped codes).

Server admins can see, scan and play every Drive library on the server, and whoever hosts the server holds the key
that protects the stored credentials. Tell users this before they connect.

**Rotating or losing `SB_SECRET_KEY`** makes every Drive credential unreadable. The app starts normally and each
credential shows `needs_reconnect` with detail `secret_key_changed`; users press Reconnect. A backup restored under
a different key behaves the same way.

### Disconnecting

`DELETE /api/drive/connections/:id` (owner or admin) revokes the token at Google (best effort), overwrites and
nulls the stored secrets, drops cached tokens and marks the connection `revoked`. Libraries that used it are kept
but unplayable. It works even if `SB_DRIVE_ENABLED` is later set to `false`. Users can also revoke SoundBucket under
Google Account, Security, Third-party access.

### Egress

The server talks only to `oauth2.googleapis.com` and `www.googleapis.com` over https, enforced by the same SSRF
layer as podcasts plus an exact host allow-list. There is no setting that redirects these hosts and
`SB_PODCAST_ALLOW_HOSTS` does not apply. A redirect to another host is refused, and `Authorization` is never sent
across a host change. A redirect to `*.googleusercontent.com` is followed without it, but whether Google redirects
media downloads at all is unverified (the live smoke test in `docs/drive-live-smoke.md` decides; remove the suffix if it
does not). Metrics: `sb_drive_*`
(requests by operation and outcome, rate-limit events, token refreshes, credentials by status, SSRF refusals); no
label holds a user, library, file or e-mail.

### Podcast libraries on Drive

A Drive library can be a **podcast library** (`kind: podcast`). Shows and episodes work as in
[Podcast libraries](#podcast-libraries). The difference is where "saved" copies go: into the owner's Google Drive
folder, not the bucket.

- **Create** one from the connect wizard (kind **Podcasts**). The folder must be writable (`podcastAllowed` in the
  folder check). Otherwise `409 drive_podcast_needs_write`.
- **Never synced or scanned.** There is no changes feed, no full rescan and no scan for these libraries. Files someone
  drops into the folder are ignored.
- **Layout.** A saved copy is `<show> [hex]/<date> <title> [hex].<ext>` in the library folder. Each file is tagged with
  Drive appProperties `sb_podcast=1` and `sb_library=<library id>`.
- **Storage.** Copies use the owner's Google storage. The server allowance and `max_storage_bytes` are not used. A full
  Google Drive makes the copy fail with `storage_full`; a refresh retries it.
- **Owner only.** Only the owner may write or trash: add a feed with preserve or backfill, change storage mode,
  retention, keep-video or backfill, pin and unpin, clear saved copies, or remove a show with `deletePreserved=1`.
  Everyone else, server admins included, gets `403 drive_owner_only`. Granted users can follow, play and add
  stream-only feeds.
- **Trash-only retention.** Retention and removal only move files to the Drive bin. A file is trashed only if it
  carries both tags and is recorded for that library. A refused trash drops the record and leaves the file in Drive.
  The retention grace period (`SB_PODCAST_RETENTION_GRACE_HOURS`) is unchanged. There is no permanent delete.
  Removing the library from SoundBucket never touches Drive.
- **Playback.** `GET /api/episodes/:id/stream` returns `source: "proxy"` with `/api/episodes/:id/fetch`. The server
  reads the file from Drive with the block cache and `Range`, under the Drive stream limits. If the owner is
  disconnected, the episode plays from the publisher. A copy missing in Drive is queued again.
- **Disconnected or read-only.** If the connection needs a reconnect, or `SB_DRIVE_READ_ONLY=true`, preserve and
  retention pause with no Google calls. They resume on reconnect or when writes are back on. Writes answer
  `409 drive_read_only`.
- **Capabilities.** `capabilities.preserve` in `GET /api/podcasts` is unchanged; clients choose per library by storage
  type.

### Libraries, scanning and the node cache

A Drive library is an ordinary library whose `storage_type` is `gdrive`. Its keys are virtual
(`drive/<libraryId>/<path in the folder>`); the prefix is never sent to Google, and no S3 call is ever made for it
(the S3 write guard refuses any write under `drive/`). Create one with `POST /api/libraries` and a `source`
(see API.md). The folder must be a real folder, not the whole My Drive; shared-drive folders are fine.

The server keeps a **node cache** of the folder tree in the database (`drive_nodes`: folders and audio/cover-image
files only; shortcuts, Google docs and `.soundbucket-incoming` are skipped). Scans list keys from that cache, so a
scan never calls Google. Drive allows duplicate names in one folder and names containing `/`: `/` becomes `_`, and
among equal names the oldest keeps the plain name while the others become `name [<first 6 of id>].ext`
(deterministic, so scans are stable). A file in several folders is indexed once (the first parent found).

The cache is refreshed three ways:

- **Full run**: first scan, "Rescan all" (`{full: true}`), the weekly `SB_DRIVE_FULL_SCAN_CRON` (default Sunday
  04:00), a page token Google no longer accepts, or a replaced Google account. It asks Google for a start page
  token first (so edits during the listing are not lost), lists the tree (one call per 1000 children plus one per
  folder) and replaces the cache in one transaction. Above `SB_DRIVE_MAX_FILES` (default 50000) the run fails with
  a plain message and nothing changes.
- **Changes poll**: every `SB_DRIVE_POLL_SECONDS` (default 300, jittered ±20 %, `0` = manual only) one
  `changes.list` call per library when nothing changed. The feed covers the whole Drive, so each change is filtered
  by ancestry; matching changes become a **targeted scan** of the affected folders (old and new location of a moved
  folder, a root-level change or more than 50 folders become a whole-library scan). The page token is stored in the
  same transaction as the cache, so a crash re-applies the same changes. The feed lags real edits by seconds to
  minutes; a manual **Rescan** also lists the root's children once so a just-added folder shows up at once.
- **Played file changed**: playback checks a file's md5 and size at most once a minute; a change updates the cache,
  drops the file's cached blocks and queues a scoped scan.

Drive libraries do not take part in the 6-hourly S3 full scan. The Phase 2 mass-missing guard applies to them as to
S3 libraries. Scan runs show `trigger` `poll`, `manual`, `full` or `upload`. Metrics: `sb_drive_scans_total{mode,result}`,
`sb_drive_changes_applied_total{effect}`.

### Playback, the block cache and limits

Drive has no presigned URLs, so every playback byte flows **Google → server → client** with `Range` support.
Capacity planning: a 10 h audiobook is about 290 MB at 64 kbit/s and 580 MB at 128 kbit/s; a FLAC album 250 to
400 MB. A phone listener uses 0.03 to 0.06 Mbit/s of real-time bitrate, so the limit is usually concurrent
connections and Google quotas, not bandwidth; offline downloads pull whole files and are the heavy case.

- **Block cache**: files are read in 4 MiB aligned blocks stored under `SB_DATA_DIR/cache/drive/<library>/<file>-<md5>/`
  (files `0600`, directories `0700`; the md5 in the path means a changed file never mixes versions). LRU eviction,
  hard cap `SB_DRIVE_CACHE_BYTES` (default 2 GiB, `0` = off, then every range streams straight through), size
  rebuilt at startup, writes via temp file and rename. Adjacent missing blocks are fetched with one upstream
  `Range`; a sequential reader gets one block of read-ahead. Disconnecting or deleting a library purges its blocks.
  Put the cache on a volume with room for the cap (a warning is logged if the cap exceeds free space).
- **Limits**: `SB_DRIVE_MAX_STREAMS_PER_USER` (client streams, cache hits included), `SB_DRIVE_MAX_STREAMS_PER_LIBRARY`
  and `SB_DRIVE_MAX_STREAMS_GLOBAL` (upstream reads; a cache hit takes none). Over a limit: `429 too_many_streams`
  with `Retry-After: 3`. `SB_DRIVE_RPS_PER_CREDENTIAL` (burst 16) throttles every call of one credential across
  scans, streams and uploads; a Google rate-limit answer halves that rate for 60 s.
- **Google quotas**: `rateLimitExceeded`/`userRateLimitExceeded`/429 back off (`min(32 s, 2^n s) × 0.5..1`, honouring
  `Retry-After`, at most 5 times) and then answer `503 drive_rate_limited`. `dailyLimitExceeded` pauses the whole
  credential for 30 minutes. `downloadQuotaExceeded` makes that file `503 drive_download_quota` for an hour; the
  cache is the mitigation for files played repeatedly. Because grantees stream through the **owner's** credential,
  an owner's quotas are shared with everyone they share with.
- **Mid-stream failures** are retried invisibly with `Range: bytes=<sent>-` up to twice. A client abort aborts the
  upstream request and frees every slot.
- **Reverse proxy**: streams are long-lived like downloads; a stalled Google read ends in `504`-like failure after
  30 s idle, so keep the proxy's read timeout above that.

Metrics: `sb_drive_streams_active`, `sb_drive_stream_bytes_total{source=cache|upstream}`, `sb_drive_cache_bytes`,
`sb_drive_cache_blocks_total{result=hit|miss|evict}`.

### The loopback probe proxy

`ffprobe` and `ffmpeg` (tags, chapters, embedded covers) never receive a Google URL or token. For a Drive object the
scanner asks the store for `probeInput`, which is `http://127.0.0.1:<port>/p/<token>/file.<ext>`: a second HTTP
listener bound to **127.0.0.1 only** on an ephemeral port, started when `SB_DRIVE_ENABLED=true`. It is never
published and must not be put behind the reverse proxy. The token is 256 random bits kept in memory (15 minutes,
500 requests, released when the subprocess ends and on disconnect or library delete); the path carries no host or id,
so it cannot be used as a generic fetcher; it accepts only `GET`/`HEAD`, refuses `Forwarded`/`X-Forwarded-*` and any
`Host` other than `127.0.0.1:<port>`, and serves bytes through the same read path as playback (Range, cache,
limits, backoff). In Kubernetes nothing needs exposing for it; it is in-pod loopback. Probe errors have the token
scrubbed from their text before they are stored or logged.

### Known limits

- Shortcuts, Google-native files, "Shared with me" items outside the chosen folder and multi-parent files are not
  indexed (one path per file: the first parent found). A moved or renamed folder is a larger rescan and may look like
  removals plus additions; listening progress follows the existing re-link rules.
- Changes appear after the feed catches up (seconds to minutes) or on a manual rescan. Under `drive.file` (mode C) and
  for mode B, anything outside what the app can see is invisible, including Drive-website drops (Picker, optional and
  not built, would be per file).
- Drive allows duplicate names in a folder; concurrent writers outside SoundBucket can still create a duplicate
  folder during an upload (scans stay stable through deterministic duplicate naming).
- Mode B writes work only in Google Workspace Shared Drives. Personal My Drive folders with a service account are
  read-only.
- The server holds Google credentials. Anyone with the server **and** `SB_SECRET_KEY` can use them (disclosed).
  Changing `SB_SECRET_KEY` disconnects every Drive credential.
- Every playback byte flows through the server. Heavy use by many listeners of one owner can exhaust the **owner's**
  Google per-user quota and per-file download limits.
- An in-place edit of an already scanned book (a track removed or renamed) follows the Phase 2 rule: the scanner
  holds the change back until the missing-file grace period has passed, exactly as for S3.
- No end-to-end hash of uploaded bytes; no overwrite or replace; deletes move to the Drive bin, never permanent delete.
- Single instance: token caches, limiters, the probe proxy and the poll timers are in memory.
  A second replica is not supported.

### Facts to verify before announcing

Written from memory of Google's documentation or from the build's assumptions, with no live access. Check each against
Google's pages (or the manual checklist `docs/drive-live-smoke.md`, never run in CI) and correct this document before it
is stated to users:

- The Drive API scopes table and the "restricted scope" definitions; which scope is which class.
- OAuth policies and app verification: the 100-user cap of unverified apps, publishing-status rules, and when brand
  verification applies to `drive.file`.
- Restricted-scope verification and the annual assessment (CASA): tier, cadence, cost, and whether a streaming proxy
  counts as server-side storage.
- The Testing-mode **7-day refresh-token expiry** and the **limit of 100 refresh tokens per account per client** (older
  ones are invalidated silently).
- Redirect URI rules: https only, no bare IPs, `*.ts.net`, authorised domains.
- Drive API usage limits, the exact 403 `reason` strings, and the 1 hour for a download-quota circuit and 30 minutes
  for a daily-limit pause.
- Whether media downloads redirect to `*.googleusercontent.com` at all (if not, drop that redirect entry).
- Resumable uploads: 256 KiB multiples, session lifetime (about a week is assumed; longer than the 48 h TTL).
- Trash retention in the Drive bin (about 30 days is assumed).
- Service-account storage-quota behaviour and Shared Drive membership roles.
- Picker behaviour with folders under `drive.file` (relevant only once Picker is built).
- The Console navigation labels in the guides (Google keeps renaming "OAuth consent screen" to "Google Auth platform").

### Not built yet

- **Picker import (6c-2)**: no `POST /api/drive/picker-token`, no `POST /api/libraries/:id/drive/picks`, nothing writes
  `drive_picks` (the table exists from migration 0008). `SB_DRIVE_PICKER_*` and `pickerAvailable` are inert, and the
  `drive_picker` rate limiter is unused. Without Picker, `drive.file` users can only use files SoundBucket created.
- **Live smoke test**: the build made no real Google call. Run `docs/drive-live-smoke.md` on a real deployment before
  relying on OAuth, uploads or media redirects.
- **Privacy page template** (`docs/privacy-template.md`) required by the spec for mode C: not in the repository.

### Uploads into Drive

Phase 5's sessions, hints, placement and ledger are reused; only the storage steps differ.

- **Whose bytes.** Uploads land in the **user's own Google Drive** and count against **their Google quota**, never
  `max_storage_bytes`, `max_libraries` or the bucket. `SB_S3_READ_ONLY` does not stop them (it describes the
  server's bucket); `SB_DRIVE_READ_ONLY=true` refuses every Drive write (uploads, folder creation, trash) while
  reads keep working. `SB_UPLOADS_ENABLED=false` still turns all uploads off.
- **Staging in Drive.** Bytes are written with a Drive *resumable session* into
  `<library folder>/.soundbucket-incoming/<uploadId>/`, a hidden-by-convention folder in the user's library root
  (created on the first part; the scanner skips it). On *complete* the file is probed through the loopback proxy,
  placed by the same rules as S3, and **moved** into its folder: a metadata change, instant, no second copy, no
  extra quota, no copy-size ceiling. The now-empty `<uploadId>` folder goes to the bin.
- **Parts.** One part per file in flight, in order. A failed part is re-sent; because Google commits in 256 KiB
  multiples the committed offset can fall inside the part, so the server discards the leading bytes it already
  has and forwards the rest. Nothing is buffered or spooled to disk. The session URI is a bearer capability: it is
  sealed in the database (the same key and AAD rules as credentials), only ever used if it is an `https` URL on the
  upload host with the expected path, and never logged. A restart loses no session (Google is asked how much it
  holds). Sessions last about a week at Google (verify), longer than the 48 h session TTL.
- **Write guard.** Every Drive write goes through one allow-list: create a folder inside the library or staging,
  start/continue a resumable session in staging, move a *staged* file into the library, trash a staged file, a
  staging folder or a **ledger** file. `files.delete`, `emptyTrash`, `permissions.*` and `drives.*` do not exist in
  the code. A refusal is counted in `sb_drive_write_refused_total`: alert on any non-zero value.
- **Delete is trash.** Removing an upload moves it to the Google Drive bin (recoverable for about 30 days, verify).
  Only files SoundBucket itself uploaded (ledger rows) can be removed; pre-existing files never can. Deleting a Drive
  library or disconnecting a credential never touches Drive.
- **Janitor** (skipped when `SB_DRIVE_READ_ONLY` or the credential is not connected): expired sessions have their
  staging folder trashed; staging folders with no session row, or whose session is finished, and older than the
  session TTL, are trashed. It runs even when `SB_S3_READ_ONLY=true`.
- **Who may upload.** The owner and admins. A grantee only if the owner granted `can_upload` **and**
  `SB_DRIVE_ALLOW_SHARED_UPLOADS=true` (default `false`): shared uploads spend the owner's Drive storage and quota.
- **Why it can be unavailable** (shown in the library list and as `409 drive_write_unavailable`):
  `drive_read_scope` (reconnect with "Read and upload"), `service_account_needs_shared_drive` (a service account has
  no storage of its own: writes work only in a Google Workspace Shared Drive), `folder_read_only`,
  `drive_needs_reconnect`, `drive_storage_full` (the user's Google storage is full), `drive_read_only`,
  `drive_disabled`.
- **Integrity.** Drive's size and md5 are checked (`size_mismatch`), but there is no end-to-end hash of the client's
  bytes (resumes cross requests); TLS plus Drive's checks are relied on (a known limit).

### Sharing and admin access

An owner shares a Drive library with other users **by exact username**, as **listener** with or without download
(`PUT /api/libraries/:id/grants/:username`, 30 per hour per owner). The owner cannot grant library admin, and
`can_upload` needs `SB_DRIVE_ALLOW_SHARED_UPLOADS`. Grantees play through the **owner's** credential, so the owner's
Google per-user and per-file download quotas are shared with everyone they share with.

Visibility: a Drive library is visible to its owner, to users with a grant, and to **server admins** (every
library, as ever; the library list marks it `private` and shows the owner). Nobody else learns it exists. Admins can
scan, play, rename, share, delete a Drive library and disconnect a user's credential (audit `drive.disconnect_admin`);
they cannot read a token through any route, the CLI or a database export. The connect screen says it plainly: *server
admins can see, scan and play every Drive library on this server, and whoever hosts this server controls the key
that protects your Google credentials*.

### Audit, metrics, rate limits, CLI

- Audit: `drive.connect`, `drive.reconnect`, `drive.disconnect`, `drive.disconnect_admin`, `drive.rename`, `drive.library_create`,
  `drive.share`, `drive.unshare`, `drive.credential_failed` (never tokens, file names, folder ids or other people's
  e-mail addresses). Google error bodies are logged as `{status, reason}` only.
- Metrics (own registry, no user, library, file or token labels): `sb_drive_requests_total{op,outcome}`,
  `sb_drive_request_duration_seconds{op}`, `sb_drive_rate_limited_total{reason}`,
  `sb_drive_token_refresh_total{outcome}`, `sb_drive_credentials{status}` (alert on `needs_reconnect`),
  `sb_drive_streams_active`, `sb_drive_stream_bytes_total{source}`, `sb_drive_cache_bytes`,
  `sb_drive_cache_blocks_total{result}`, `sb_drive_scans_total{mode,result}`, `sb_drive_changes_applied_total{effect}`,
  `sb_drive_upload_parts_total{outcome}`, `sb_drive_write_refused_total`, `sb_drive_ssrf_blocked_total{stage}`.
- Rate limits (counted in `sb_auth_rate_limited_total{scope}`): `drive_connect` 10/hour/user, `drive_callback`
  30 per 15 min per IP, `drive_scan` 6/hour/library (manual rescans), `drive_share` 30/hour/user.
- CLI (see `CLI.md`): `soundbucket drive list`, `soundbucket drive disconnect <username> [--connection id] [--revoke]`,
  `soundbucket users drive-limit <username> <n|default>`. There is no command to show or export a credential.

## Lidarr: album requests and automatic pickup (phase 7)

SoundBucket connects to **one Lidarr that you run** so that music Lidarr
imports into the bucket shows up within a minute (the webhook), and members you allow can request albums. It never
downloads anything itself, never talks to indexers, never writes to the bucket for this feature, and **never deletes
anything in Lidarr**: its only writes are "add this album (its artist unmonitored, `monitor: none`)", "monitor this
album" and the `AlbumSearch` command. `SB_S3_READ_ONLY=true` stays on; Lidarr writes to the bucket through its own
key on its own host. Setup steps are in `SETUP.md` ("Connecting Lidarr").

With `SB_LIDARR_URL` unset the feature is off: every phase 7 route answers `404 lidarr_disabled`, nothing polls
and nothing is exported as `sb_lidarr_up`.

### Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `SB_LIDARR_URL` | unset | Lidarr origin, for example `http://lidarr-ts.soundbucket.svc.cluster.local:8686`. `http` or `https`, an optional URL base path, no query, no credentials. Unset disables phase 7. The origin only ever comes from here. |
| `SB_LIDARR_API_KEY` | unset | Lidarr's API key (Settings, General). **Required with the URL. Secret**: sent only in the `X-Api-Key` header; never logged, returned or audited. |
| `SB_LIDARR_LIBRARY_ID` | unset | The SoundBucket **music** library Lidarr feeds. Required; startup fails when it does not exist, is not a music library or is not on S3. |
| `SB_LIDARR_ROOT_FOLDER` | unset | Lidarr's root folder as Lidarr sees it, for example `/music`. Required, absolute. It must equal a Lidarr root folder exactly (checked at startup, by `soundbucket lidarr test` and by the admin status). Paths under it map to library-relative folders. |
| `SB_LIDARR_LIBRARY_SUBFOLDER` | unset | Where Lidarr's root folder sits inside the library, for example `Lidarr` when the library is `Music/` and Lidarr's root folder is the bucket's `Music/Lidarr/`. Unset means the root folder is the library itself. Keeping Lidarr in a subfolder means it never sees (or renames) files already in the library. |
| `SB_LIDARR_QUALITY_PROFILE` | first profile | Name of the Lidarr quality profile for new artists. |
| `SB_LIDARR_METADATA_PROFILE` | first profile | Name of the Lidarr metadata profile for new artists. |
| `SB_LIDARR_WEBHOOK_PASSWORD` | unset | Shared secret for `POST /api/hooks/lidarr` (basic auth, username `lidarr`), **at least 24 characters. Secret.** Unset: the webhook answers 404 and pickup relies on the scheduled scan. |
| `SB_LIDARR_TIMEOUT_MS` | `15000` | Per-call timeout. Lidarr's lookups go to its metadata server and can be slow. |
| `SB_LIDARR_POLL_SECONDS` | `120` | Status poll interval while any request is `sent` or `downloading`. |
| `SB_LIDARR_REQUESTS_PER_DAY` | `10` | Requests a member may create per rolling 24 h (admins exempt). Per-user override on the admin user page. |
| `SB_LIDARR_MAX_OPEN` | `25` | Open requests per member. |
| `SB_LIDARR_STALE_DAYS` | `14` | A `sent` request with no grab after this long becomes `stalled`. It stays monitored in Lidarr. |
| `SB_LIDARR_RESCAN_MINUTES` | `2,5,15` | After an import, retag or rename webhook, scan the same album folders again at these minutes (up to 6 ascending values, 1 to 1440). Covers a Lidarr root that reaches the bucket later than Lidarr reports the import (an rclone mount's write-back, a sync job). `off` (or `0`) turns it off. |

`soundbucket config check` prints the configuration with both secrets redacted. Without a URL, setting any other
`SB_LIDARR_*` value only produces a warning.

### Who can request

Per member: **Off** (default), **Needs approval** or **Automatic**, set by a server admin on the admin user page or
in the invite. Server admins are always automatic. A member also needs a grant (any role) on the Lidarr library.
Server admins and **library admins of the Lidarr library** approve, reject, retry and see every request. Requests
are only ever made into that one library.

### What each status means

| Status | Meaning |
| --- | --- |
| `pending_approval` | Waiting for an approver. |
| `rejected` | An approver said no; the reason is shown to the requester. |
| `sent` | Handed to Lidarr; it is searching. |
| `downloading` | Lidarr grabbed a release (webhook `Grab`, the queue, or the history). |
| `imported` | Lidarr has the files; SoundBucket has not found the album in the library yet. |
| `available` | The album is in the library (matched by release-group MBID after a scan; a case-folded artist and title match is the fallback and is logged as weak). |
| `stalled` | No grab after `SB_LIDARR_STALE_DAYS`. Still monitored in Lidarr, which keeps watching RSS; many stalled requests finish on their own. An admin can "Search again" (retry). |
| `failed` | Lidarr could not be reached or refused, or the album was unmonitored or removed in Lidarr. An admin can retry. |
| `cancelled` | Cancelled in SoundBucket only. |

A second member asking for an album that is already open becomes a watcher of the same request.

### Pickup

The webhook queues a **targeted scan** of the folders involved (`trigger: "lidarr"`); bursts are merged and past 50
folders become one whole-library run. A delete event scans too, and the normal missing-file handling and the
mass-missing guard apply unchanged. The 6-hourly scheduled scan remains the safety net.

Lidarr sends the import webhook as soon as it has written the files to its root folder. When that folder is an
rclone mount of the bucket (`--vfs-cache-mode writes`) or is copied to the bucket by a job, the upload is still under
way, and the first targeted scan finds nothing or only part of the album. So import, retag and rename webhooks also
schedule follow-up targeted scans of the same folders at `SB_LIDARR_RESCAN_MINUTES` (default 2, 5 and 15 minutes).
They are cheap (one listing of the album folder; unchanged files are skipped), a newer webhook for the same folders
restarts the schedule, and pending ones are dropped on shutdown, where the scheduled scan picks up anything left.
An album that takes longer than the last mark to upload waits for the scheduled scan or a manual one.

### Troubleshooting

Run `soundbucket lidarr test` (also in the container: `docker compose exec soundbucket node dist/index.js lidarr
test`). It says what is wrong in plain words.

- **"Lidarr refused the API key"** (`lidarr_auth`): copy the key again from Lidarr, Settings, General; it is
  case-sensitive. Rotating it in Lidarr breaks SoundBucket until the Secret is updated.
- **"Cannot reach Lidarr"** (`lidarr_unavailable`): wrong host or port, Lidarr stopped, or on Kubernetes the Tailscale
  egress proxy is down (`kubectl -n tailscale get pods`; the egress Service must exist in the `soundbucket` namespace
  and the NetworkPolicy must allow TCP 8686 to the `tailscale` namespace).
- **Root folder mismatch**: `SB_LIDARR_ROOT_FOLDER` must equal a Lidarr root folder exactly (Settings, Media
  Management). Webhook paths outside it are ignored with a warning in the log.
- **Webhook 401**: the password in Lidarr (Settings, Connect, Webhook) must equal `SB_LIDARR_WEBHOOK_PASSWORD`, the
  username is `lidarr`. Failures are audited as `lidarr.webhook_auth_failed`. 429 means more than 60 per minute from
  one address. The webhook "Test" button shows up as "last webhook" on the admin status.
- **Webhook 404**: Lidarr or the webhook password is not configured on this server.
- **Imported but never `available`**: the album is not found in the library. Check that Lidarr's album folder
  format contains the album title (the default does), that Lidarr writes MusicBrainz tags, and that the scan ran
  (admin, library, scan runs).
- **`lidarr_bad_response`**: SB_LIDARR_URL points at something that is not Lidarr v1 (URL base?), or a Lidarr
  version whose API shape differs. The shapes SoundBucket uses are all in `src/lidarr/client.ts`.

### Metrics, audit, CLI

- `sb_lidarr_requests_total{call,outcome}`, `sb_lidarr_latency_seconds{call}`, `sb_lidarr_webhooks_total{event,outcome}`,
  `sb_music_requests{status}`, `sb_lidarr_up` (1 or 0 from the poller and the status check; absent until the first
  check). Alert suggestion: `sb_lidarr_up == 0` for 30 minutes (warning).
- Audit: `request.create`, `request.approve`, `request.reject`, `request.cancel`, `request.delete`, `request.retry`,
  `request.send_failed`, `user.music_requests` (old and new), `lidarr.webhook_auth_failed`.
- CLI: `soundbucket lidarr status`, `soundbucket lidarr test` (see `CLI.md`).

### Known limits (phase 7)

- SoundBucket cannot tell *why* Lidarr found nothing; `stalled` only means no grab yet. Lidarr keeps watching RSS
  for monitored albums, so many stalled requests complete later on their own.
- Lidarr picks the release (edition, track count) by its own profile; a request is for the release group.
- Cancelling never removes anything from Lidarr or the bucket; remove it in Lidarr if you want it gone.
- Folder layout is whatever Lidarr's naming produces; SoundBucket's "one folder = one album" rule needs the album
  folder format to contain the album (the default `{Album Title} ({Release Year})` does).
- When Lidarr already holds every track of a requested album, or the poller sees files, the follow-up scan is a
  whole-library run (SoundBucket is not told the folder).
- Covers are served as fetched (jpeg, png or webp, at most 500 KB) from a 24 hour in-memory cache of 200 entries.
- The Lidarr v1 shapes in `src/lidarr/client.ts` are written from the spec and still need checking against your
  Lidarr version (`/api/v1/...`, its OpenAPI document and the webhook docs).
