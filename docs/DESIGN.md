# SoundBucket — Design (v0 draft)

Self-hosted server for **audiobooks, music, podcasts and sermons**. Media lives in an S3-compatible bucket
(Ceph RGW, MinIO or a hosted S3 service), state in SQLite on the host, clients are a PWA now and a native
Android app later. Status: draft; open questions from rounds 1–2 resolved (§11).

---

## 1. Requirements (as agreed)

| Area               | Requirement                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------- |
| Media types        | Audiobooks, music, podcasts, sermons ([SERMONS.md](SERMONS.md))                            |
| Storage            | S3-compatible bucket is the **source of truth** (Ceph RGW, MinIO, hosted S3 services)           |
| Deploy             | Docker single host or Kubernetes (singleton). NPM, Tailscale and/or Cloudflare in front     |
| Scale (per server) | Hundreds of books, thousands of songs, ~1 TB, 2–4 users. Possibly public project later      |
| Database           | SQLite, single host. Up to 12 h data loss acceptable. Easy, tested recovery                 |
| Progress           | Audiobooks, sermons and podcasts. Last-write-wins across devices                                |
| Bookmarks          | Audiobooks                                                                                  |
| Auth               | Local accounts, TOTP 2FA, **no email dependency**                                           |
| Sharing            | Share specific libraries with specific users                                                |
| Uploads            | From the web app and the future Android app                                                 |
| Acquisition        | Manual adds/uploads for now. Lidarr later. MusicBrainz + Cover Art Archive for metadata/art |
| Clients            | PWA first (Android target, offline downloads), native Android later. No casting             |
| Ops                | Health checks, Prometheus metrics, backup integrity checks. Downtime on upgrade is OK       |
| Migration          | One-time import of **progress + bookmarks** from audiobookshelf **v2.36.1**                 |
| Playlists          | **In** (phase 3): private to their owner, owners can reorder, edits need the network. Rule-based **smart playlists** and Liked Songs since phase 8 |
| Not needed         | ABS client compatibility, a hand-editable queue, shared or collaborative playlists. Subsonic API only if cheap (later phase) |

---

## 2. Big decisions

### 2.1 New codebase, ABS as reference (not a fork)

ABS's core assumptions (library = local folder, filesystem watcher, ffprobe on local paths,
music bolted on later) are the exact parts we need to change. A fork would mean fighting
them on every upstream merge. Instead:

- New server, own data model built around object storage.
- Port specific ABS pieces where useful (metadata providers, chapter handling, podcast
  feed parsing), with attribution.
- **License: AGPL-3.0.** Anyone may use, self-host and modify it; donations and paid hosting
  are allowed. Anyone running a _modified_ public instance must publish their changes.
  It is compatible with porting GPL-3.0 ABS code, but ported code stays GPL-licensed, so a
  closed-source paid edition is never possible. If outside contributors join, add a CLA early
  to keep the option to relicense your own code later.

### 2.2 Stack: TypeScript end to end

- **Server:** Node 24 LTS, TypeScript 6, Fastify 5, Drizzle ORM on `better-sqlite3`, Zod 4 schemas.
- **PWA:** SvelteKit (static adapter), Workbox service worker.
- **Shared:** one `packages/api` with Zod schemas → typed client for PWA and a generated
  OpenAPI spec for the Android app.
- **Media tooling:** `ffprobe` / `ffmpeg` in the container.

Why: ABS is Node so its code ports directly, server and client share types, the
contributor pool is large, and at 2–4 concurrent users Node's overhead is irrelevant.
(Go would be the pick if per-server footprint ever matters more than reuse.)

### 2.3 Native S3, no mount (with one exception)

The server talks to the bucket via the AWS S3 SDK (path-style, custom endpoint), never via
a FUSE mount. Mounts are the main reliability risk (stale handles, partial reads, hung
I/O blocking the event loop).

Exception (later phase): **Lidarr** needs a real filesystem. See 2.7.

**Storage adapters (phase 6).** Everything above storage (scanner, strategies, items, progress, grants, search)
only sees *keys*. A `Storage` interface (`src/storage/storage.ts`) with capabilities (`directUrl`, `rangeReads`,
`serverSideMove`, `parallelParts`, `changeFeed`, `metersQuota`) sits between them and a backend: `ObjectStore` is
the S3 adapter and `DriveStorage` (`src/drive/storage.ts`) the Google Drive one. `CombinedRegistry.forLibrary(lib)`
(`src/drive/runtime.ts`) dispatches on `libraries.storage_type`; S3 stays `forBucket`-only. Dropbox, OneDrive or
WebDAV later means a new adapter, a `storage_type` value and a credentials mode; the scanner, routes and PWA do
not change. A Drive library has a virtual prefix (`drive/<id>/`) that is never sent anywhere and no S3 object.

### 2.4 Streaming: presigned URLs for direct play, server for transcode

**Proxy vs presign (phase 6).** `capabilities.directUrl` decides. S3 hands out presigned URLs. Drive has none, so
the server proxies every byte (Range, a block cache, concurrency and rate limits, backoff) under the *owner's*
credential, and `ffprobe` reads Drive files through a loopback-only proxy URL, never a Google URL or token.

- **Direct play (default):** `GET /api/items/:id/stream` checks auth + library ACL and returns
  a short-lived **presigned GET URL** (default 6 h). The client plays from the bucket with
  HTTP range requests, so server bandwidth ≈ 0. If a URL expires mid-session, the client gets
  a fresh one and resumes at the same position.
- **Transcode (when needed):** the client asks for a profile (e.g. Opus 64k for mobile data).
  The server runs ffmpeg on a presigned URL, writes HLS segments to a local cache dir
  (LRU-evicted, size-capped), and serves them itself.
- **Music** uses the same model: `GET /api/tracks/:id/stream` returns one presigned URL for a track, and
  `POST /api/tracks/streams` returns up to ten at once so the player can fetch the current and next tracks in
  one round trip. There is no gapless playback and no transcoding yet.
- **Offline downloads:** the native Android app uses the same presigned URLs (CORS is a
  browser rule, native HTTP clients ignore it). The **PWA downloads through the server**
  (`GET /api/items/:id/files/:fileId/download` for a book file and `GET /api/tracks/:id/download` for a
  track, same origin, streamed from the bucket with range support).
- **No CORS dependency.** Several S3-compatible providers **don't support bucket CORS policies**:
  a preflight returns 200 but no `Access-Control-Allow-Origin`, so browser `fetch()` to the bucket is blocked.
  `<audio src="<presigned>">` is unaffected (media elements don't need CORS), so only browser
  `fetch()` (downloads, uploads) goes through the server.

### 2.5 Bucket layout

```
<bucket>/
  books/<Author>/<Series?>/<Title>/...      # managed by SoundBucket
  music/<AlbumArtist>/<Album>/...           # managed by SoundBucket (Lidarr later, see 2.7)
                                            # scanned read-only: one folder = one album, tags decide the content
  podcasts/<Show> [<id8>]/<date> <Title> [<id8>].<ext>   # only for feeds set to "preserve" (or pinned episodes); never scanned
  incoming/<uploadId>/...                   # staging for uploads, lifecycle-expired after 7d
  _system/backups/soundbucket-<timestamp>.sqlite.zst
  _system/art/<hash>.webp                   # fetched/extracted artwork, resized variants
```
A library maps to **a prefix** in a bucket (multiple buckets/endpoints supported, one per library if desired).

### 2.6 Scanning and ingest

No filesystem watcher. Three triggers feed one ingest queue (in-process, persisted in SQLite):

1. **Reconcile scan** (scheduled, default every 6 h, plus manual): `ListObjectsV2` over the
   library prefix, diff against DB by key + ETag + size. New/changed → probe. Missing →
   mark missing (soft delete after grace period, keeps progress).
2. **Upload completion** (from our own upload flow).
3. **Webhook** (`POST /api/hooks/lidarr`, `/api/hooks/generic`) → targeted rescan of a prefix.

Probing: `ffprobe` against a presigned URL reads only headers (range requests), not the
whole file. Cover art and chapters extracted the same way.

### 2.7 Lidarr integration

Phase 7 replaces the sketch below: Lidarr runs on its own host with an rclone mount of `music/`, the server
reaches it over a private network (for example Tailscale), its webhook triggers targeted scans, and permitted members request albums from the
app. The sketch is kept for history. Until phase 7 ships, music is added manually (upload or direct to the
bucket + rescan).

Lidarr organises files itself and **re-downloads anything it thinks is missing**, so we
must not move or delete its files out from under it. Plan:

- Lidarr's root folder is an **rclone mount** (VFS write cache) of `bucket/music/`, on the
  Lidarr container only. SoundBucket treats `music/` as read-only/external.
- Lidarr **Connect → Webhook** (On Import / On Upgrade / On Rename) → SoundBucket rescans
  that album prefix.
- **Spotify → Lidarr is built in:** Lidarr's Spotify import lists (playlists, saved albums,
  followed artists) add wanted albums. We don't need our own Spotify integration for v1.

### 2.8 Uploads

1. Client `POST /api/uploads` (target library, file list) → server creates an upload session
   in `incoming/<uploadId>/`.
2. Upload path depends on the client:
   - **PWA:** chunked upload to the server (`PUT /api/uploads/:id/parts/:n`, resumable). The
     server streams each chunk into an S3 multipart upload part. Nothing is buffered whole.
   - **Native app:** server returns **presigned multipart part URLs** and the app uploads
     straight to the bucket (no CORS in native clients).
3. Client `POST /api/uploads/:id/complete` → server probes, matches metadata, copies to the
   canonical key (server-side `CopyObject`), deletes staging.
4. Bucket lifecycle rule expires abandoned `incoming/` uploads.

**As built (phase 5a).** Only the PWA path exists. Parts live under a file
(`PUT /api/uploads/:id/files/:fileId/parts/:n`) because a session holds many files; the session and file rows keep
`s3_upload_id`, so presigned part URLs for the native app later are a new endpoint, not a new model.
Staging is `incoming/<uploadId>/<fileId>` in the target library's bucket; `complete` returns `202` and a
background worker probes, places, copies, records the object in the upload ledger (`uploaded_objects`, which is
also the quota and the "who may delete what" record) and runs a targeted scan. All writes go through one `uploads`
S3 client with a write-scope allowlist, and `SB_S3_READ_ONLY` refuses everything first with `409
storage_read_only`. The lifecycle rule is documented, never installed. Details, limits and quota rules:
`docs/OPERATIONS.md#uploads-and-user-libraries`. §2.8.1 is implemented as written:
allowances start at zero, uploading needs the right and room. The data model (§3) gains
`uploads`, `upload_files`, `uploaded_objects`, per-user `max_libraries`/`max_storage_bytes`, `library_grants.can_upload`
and `libraries.owner_user_id`/`bucket`; the views (§8) gain the Upload screen, "Your uploads" and the quota card.

Permission: server **admins**, users with the **library admin** role on that library, and users whose
grant on that library has **can upload** set (see 2.8.1).

#### 2.8.1 User quotas (confirmed 2026-11-09)

Invited users can be allowed to upload and to create their own libraries, within limits set by an admin.

- **Set on the invite, editable later** on the user in the Admin tab (`/admin`). An invite carries library grants
  (each with an optional **can upload** flag) and two limits: **max libraries** the user may create (default 0:
  no creating) and **max storage** in bytes (default 0: no uploading). Admins have no limits.
- **Uploading to a shared library** needs a grant with *can upload* (or library admin) **and** room in the
  uploader's storage quota.
- **Creating a library** needs `owned libraries < max libraries`. A user-created library lives under an
  admin-configured root (`SB_USER_LIBRARY_BUCKET`/`SB_USER_LIBRARY_PREFIX`, layout
  `<prefix>/<userId>/<libraryId>/`); users never pick arbitrary bucket prefixes. The owner is that library's
  library admin. Sharing it with other users stays an admin action for now.
- **Storage used = total bytes of files the user uploaded and that still exist**, in shared or own libraries.
  Files already in the bucket or added by Lidarr or admins count against nobody. Checked when an upload session
  starts (declared sizes) and again on complete (actual sizes); an upload that would pass the limit is refused
  with `413 quota_exceeded`. Going over after an admin lowers a limit blocks new uploads only; nothing is deleted.
- Users see "N of M libraries · X of Y used" on Account; admins see the same per user.
- Built with uploads (phase 5). The test instance's bucket key is read-only, so uploads are tested against
  MinIO only until a writable target exists.

**Confirmed decisions (2026-11-10).** Podcasts share this allowance. Anyone with access to a podcast library may
add feeds and manage the ones they added (library and server admins manage all). Streaming costs nothing. Saving
episodes ("preserve") is counted as **storage used** for the user who added the feed, together with their uploads:
`used = uploaded files + preserved episode files of feeds they added`. It needs a non-zero allowance with room
(server admins are unlimited) and a writable bucket; an episode that would not fit is skipped, stays streamable and
is marked "storage full". Feeds that predate this have no adder and are admin-managed. The Library screen shows
library sizes (`GET /api/storage/summary`, from the `files` table) and, for admins, the total.

### 2.9 Metadata providers

| Type       | Sources (in priority order, configurable)                                       |
| ---------- | ------------------------------------------------------------------------------- |
| Music      | Embedded tags → folder and file names (gaps only) → MusicBrainz (opt-in, off by default, 1 req/s, proper User-Agent, fills empty fields only) → Cover Art Archive |
| Audiobooks | Embedded tags / folder names → Audnexus (Audible) → Open Library / Google Books |
| Podcasts   | RSS feed itself; iTunes Search API for discovery                                |

User edits are stored as overrides and never overwritten by a refresh.

### 2.10 Podcasts

Server polls subscribed feeds on a schedule (phase 4a, as built; details in `docs/OPERATIONS.md`). Each feed has a
**storage mode**, chosen when it's added and changeable later:

- **stream** (default): episodes play straight from the publisher's enclosure URL. Nothing
  is stored except metadata and progress. This needs no bucket write, so it works with `SB_S3_READ_ONLY=true`.
- **preserve**: episodes are downloaded into the bucket (retention: keep all / last N /
  N days, deleted after a grace period, never from a listing) and streamed with presigned URLs like any other
  file. A read-only bucket refuses this mode with `409 bucket_read_only`.
- Individual episodes in a `stream` feed can be pinned to **preserve** (e.g. before a
  publisher removes old episodes).

**Playback sources, in this order** (`GET /api/episodes/:id/stream`):

1. A healthy preserved copy: `presigned` bucket URL (no `can_download` needed to play).
2. An `https:` enclosure: `direct`, the browser plays the publisher's URL itself (`<audio>` doesn't require CORS).
3. Otherwise `proxy`: `http://` enclosures (blocked as mixed content on an HTTPS app), or everything when
   `SB_PODCAST_PROXY_ALL=true`.

`fallbackUrl` is always the proxy, for a direct URL the browser can't play. The proxy,
`GET /api/episodes/:id/fetch`, streams a preserved copy through the shared download code, or the publisher's file
through the server's only outbound client, with `Range` forwarded and a truncated upstream body turned into a
destroyed connection. PWA offline downloads use it too (`?dl=1`, `?bg=1`, which need `can_download`), because most
podcast hosts don't send CORS (and our own bucket can't, see 2.4).

**Outbound safety.** Feed, enclosure, cover and directory URLs are untrusted. One client (`safeFetch`) is the only
way the podcast code touches the network: http/https on ports 80 and 443, every resolved address must be public
(the checked address is the one connected to, so DNS rebinding fails), redirects are re-checked per hop, size and
time are capped, and nothing identifying is sent. `SB_PODCAST_ALLOW_HOSTS` is the one, environment-only escape hatch
for hosts on your own network. The page sends `Referrer-Policy: no-referrer` and a CSP `media-src` that allows
`https:` so direct play works.

**Video podcasts (confirmed 2026-11-09):** only those published as RSS with a video enclosure
(`.mp4`/`.m4v`). They play as audio by default (background-safe on Android), with a **Watch** button that
opens a full-screen `<video>` with picture-in-picture sharing the same position (the stream response's `watch`
field). As built: `preserve` stores audio only unless the feed has `keep_video`; the audio is a lossless remux
(`ffmpeg -c:a copy`) of AAC to `.m4a` or MP3 to `.mp3`, run on a local file only. Any other audio codec in a
video container is not transcoded (no transcoding before phase 6), so that episode stays stream-only. Offline
audio for a stream-mode video episode comes from a regenerable audio cache under `<SB_DATA_DIR>/podcast-cache`
(`POST /api/episodes/:id/audio`), which needs no bucket write. YouTube- or Spotify-only shows and HLS
(`.m3u8`) enclosures are out of scope.

---

## 3. Data model (sketch)

Typed models per media kind with a shared base, so sharing, progress, art and search
work the same everywhere.

```
users(id, username, password_hash[argon2id], totp_secret_enc, is_admin, created_at, disabled)
recovery_codes(user_id, code_hash, used_at)
sessions(id, user_id, kind[web|device], device_name, refresh_hash, last_seen, expires_at)
invites(code_hash, created_by, expires_at, library_grants_json, used_by)

-- phase 6: libraries.storage_type[s3|gdrive], credential_id, storage_config_json; users.can_use_drive, max_drive_libraries
drive_credentials(id, user_id, mode[byo|service_account|server], scope_level, client_enc, refresh_enc, status, ...)  -- secrets sealed, AAD-bound to row+owner
drive_oauth_states, drive_nodes(library_id, file_id, parent_id, name, mime, size, md5, ...), drive_sync_state, drive_picks
upload_files.remote_id / remote_session_enc / received_bytes; uploaded_objects.remote_id / counts_toward_quota (Drive rows: 0)

storage_targets(id, endpoint, region, bucket, access_key_enc, secret_enc, path_style)
libraries(id, name, kind[book|music|podcast|sermon], storage_target_id, prefix, managed_by[app|external])
library_grants(library_id, user_id, role[listener|library_admin], can_download)
  -- library_admin: upload, edit metadata, manage every feed (any member can add one and manages their own), rescan. Granting access stays server-admin only.

files(id, library_id, key, etag, size, mime, duration_ms, codec, bitrate, probed_at, missing_since)
items(id, library_id, kind[book|album|podcast|sermon], title, sort_title, cover_art_id, added_at, updated_at)
  -- a library has one kind, chosen at creation and never changed. A sermon is an items row of kind 'sermon' with a books row (one audio file per item).

-- book
books(item_id, subtitle, description, publish_year, asin, isbn, language, explicit, preached_on)  -- preached_on: sermons only
book_files(item_id, file_id, idx)             -- multi-file books
chapters(item_id, idx, start_ms, end_ms, title)
people(id, name, sort_name, mbid?)            -- authors and narrators (global, unique by name)
item_people(item_id, person_id, role[author|narrator], idx)
series(id, name) / item_series(item_id, series_id, sequence)

-- music (phase 3, as built in apps/server/src/db/schema.ts; an album is an items row with kind 'album')
artists(id, library_id, name, norm_name, sort_name, mbid, created_at)   -- per library, unique(library_id, norm_name)
albums(item_id, album_artist_id, year, type[album|compilation|single|ep|other], compilation, disc_count,
       mbid_release, mbid_release_group, mb_status[pending|matched|nomatch|error], mb_attempted_at,
       metadata_source[scan|musicbrainz])
tracks(id, library_id, album_item_id, file_id[unique], disc, number, title, sort_title, duration_ms,
       mbid_recording, added_at, first_artist_sort)  -- the id follows the file, so it survives renames (file re-link);
                                              -- first_artist_sort is kept by triggers on track_artists (sort by artist)
track_artists(track_id, artist_id, idx)       -- a track can have several artists
playlists(id, user_id, name, kind, rules_json, cover_album_id?, created_at, updated_at)
                                                           -- unique(user_id, name) ignoring case; cover_album_id has no foreign key
playlist_tracks(playlist_id, track_id, position, added_at) -- no foreign key on track_id: purges never shrink a playlist
music_search  -- second FTS5 table (album | artist | track rows), written by the scanner

-- podcast (phase 4a, as built in apps/server/src/db/schema.ts; a show is an items row with kind 'podcast')
podcasts(item_id, feed_url, feed_url_hash, cover_url, site_url, author, description, language, explicit,
         storage_mode[stream|preserve], retention_kind[all|last_n|days], retention_value, keep_video,
         poll_interval_minutes, etag, last_modified, last_polled_at, last_success_at, next_poll_at,
         consecutive_failures, last_error, feed_status[pending|ok|error|gone], created_by, created_at)
episodes(id, podcast_item_id, guid, title, description, pub_date, season, number, episode_type[full|trailer|bonus],
         explicit, enclosure_url, enclosure_type, enclosure_size, media_kind[audio|video], duration_ms, pinned,
         file_id?[unique], preserve_state[none|queued|running|done|failed], preserve_attempts, preserve_next_at,
         preserve_error, retention_expired_at, first_seen_at, updated_at)   -- unique(podcast_item_id, guid)
podcast_follows(user_id, podcast_item_id, created_at)
podcast_search  -- third FTS5 table (podcast | episode rows), written by the poller

-- user state
progress(user_id, target_type[book|episode], target_id, position_ms, duration_ms,
         is_finished, finished_at, client_updated_at, device_id)    -- LWW on client_updated_at
bookmarks(id, user_id, book_item_id, position_ms, note, created_at, updated_at, deleted_at)
play_history(user_id, target_type[book|episode|track], target_id, started_at, listened_ms, device_id,
             context_type[album|playlist]?, context_id?, client_id?)  -- append-only; unique(user_id, client_id)

art(id, hash, source[folder|embedded|caa|...], width, height, key)
search_fts  -- SQLite FTS5 over titles, people, series (books); music_search covers music
```

**Music has no progress.** No `progress` row is ever written for a track, and there is no resume position or
"finished" state. The per-user music state is playlists (manual or smart), **likes** (`track_likes`, private to the
member, no foreign key on the track so a purge plus rescan cannot lose them) and `play_history`. A play (a track
heard for at least `SB_PLAY_MIN_SECONDS`, or half of a shorter track) is one history row with its album, playlist,
Liked Songs or radio as context. Albums, playlists and Liked Songs feed the Home shortcut tiles and the music home
rows (see "Personal music" below).

**Artists are their own table, per library**, not `people`: artist lists must be library-scoped, and `people`
is global and unique by name. Authors and artists never mix.

**Progress sync:** the client sends `position_ms` + `client_updated_at` (device clock); the server
keeps the newest. Offline devices queue updates and flush on reconnect. `play_history` is
append-only so a wrong LWW decision is recoverable.

---

## 4. Auth and sharing

- Local accounts, **argon2id** hashes, per-IP + per-account login rate limiting.
- **TOTP 2FA** (RFC 6238) with 10 single-use recovery codes. Admin can reset a user's 2FA.
- **Passkeys** (WebAuthn, `@simplewebauthn/server`): an extra way to sign in (username-less, user verification
  always required, replaces password + TOTP in one step) and to confirm sensitive actions (a fresh assertion in
  place of password + code). Relying party = the host of `SB_PUBLIC_URL` only, never derived from request
  headers; the Android app's `android:apk-key-hash` origin is accepted for the configured fingerprints. One
  `passkeys` table (random per-user handle, `rp_id` per row so a host change leaves old rows unusable, not
  deleted); challenges live in memory (single process), single use, bound to purpose, user and session. At most
  10 per user; admin resets never remove them. Passwordless-only accounts are out of scope.
- **No email:** users join via **admin-generated invite links** that can carry library
  grants. Password resets are admin-initiated (one-time reset link the admin hands over).
- Web: HttpOnly secure session cookie. Android: device-bound refresh token + short access
  token. Users can list and revoke their sessions/devices.
- Sharing = `library_grants`. Admin sees everything. Every API query is library-scoped at the
  query layer, not filtered afterwards.
- Trust `X-Forwarded-*` only from configured proxy CIDRs (NPM, Tailscale).
- The one thing reachable without an account is a shared clip (`/s/<token>`, see "Sharing a clip" in section 8).

---

## 5. Database backup and recovery

SQLite in WAL mode on a local Docker volume (never on NFS).

**Backup job** (default every 12 h, configurable, plus on-demand and **before every schema
migration**):

1. Online backup (`db.backup()`, copies in steps and yields) to `/data/tmp/`: consistent, no downtime.
2. Verify the copy in a worker thread: `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, row counts on key
   tables sane vs. live DB; a sharp drop against the last healthy backup holds pruning (`backup-counts.json`).
3. Compress (zstd), upload to `_system/backups/`, then `HeadObject` to confirm size/checksum.
4. Retention: keep e.g. 14 × 12-hourly, 8 weekly, 6 monthly.

**Restore-test job** (weekly): download latest backup, decompress, open, integrity check.
Result exposed as a metric and on the admin page.

**Recovery:**

- `soundbucket backup list` / `soundbucket restore [--latest | --at <timestamp>]` CLI.
- **Auto-restore on empty start:** if `/data/soundbucket.db` doesn't exist and
  `SB_AUTO_RESTORE=true`, restore the latest verified backup before starting. A fresh host
  needs only the compose file + bucket credentials to rebuild.
- After restore, a reconcile scan re-syncs media from the bucket (the source of truth), so
  only user state since the last backup is lost.
- Upgrade path to Litestream (seconds of loss) is possible later without a model change.

---

## 6. Observability

- `GET /healthz` — liveness (process up).
- `GET /readyz` — DB writable, bucket reachable (HeadBucket), ffprobe present. No CORS check (many providers don't support it; the design doesn't need it).
- `GET /metrics` — Prometheus: HTTP latency/status, active streams/transcodes, ingest queue
  depth, scan duration/errors, S3 request errors by op, `sb_backup_last_success_timestamp`,
  `sb_backup_last_verify_ok`, DB size, transcode cache size.
- Structured JSON logs (pino), request IDs.
- Admin page: last backup, last restore-test, last scan, missing-file count. (Planned, with Lidarr: Lidarr hook status. Lidarr is not built; see §2.7.)

---

## 7. ABS v2.36.1 migration (one-time)

`soundbucket import-abs --db absdatabase.sqlite --user-map abs_user=sb_user`

1. Read ABS `users`, `libraryItems`, `books`, `podcastEpisodes`, `mediaProgresses`,
   and bookmarks (stored per user in ABS). Exact columns verified against the real DB file
   first.
2. Match ABS items to SoundBucket items in order: relative path within library → ASIN/ISBN →
   normalised title + author. Episodes by GUID, then enclosure URL, then title + date.
3. Dry run by default: prints matched / ambiguous / unmatched report. `--apply` writes.
4. Imported progress gets `client_updated_at` = ABS `lastUpdate`, so LWW behaves.

The existing library is already in the bucket with the same relative folder structure as
the ABS folders, so path matching should be near 100%.

---

## 8. PWA (Android target)

- SvelteKit static build served by the server.
- **Media Session API** for lock-screen/notification controls, background audio in Chrome.
- **Offline:** downloads stored in OPFS, `navigator.storage.persist()` requested. Download
  manager with per-item status. Offline progress queued in IndexedDB, flushed on reconnect.
- Views: Home (continue listening / recently added / shortcut tiles), Books, Music (Overview with the home rows, a playlists grid
  (Liked Songs first) and the albums grid, a Playlists tab, Artists, Songs, with Album, Artist and Playlist detail), Podcasts, Search, Downloads, Upload,
  Settings (default views, 2FA, sessions), and Admin (server admins only, its own tab after Library:
  users and invites, then the Libraries section; `/library/admin` redirects to it). Default views (Home chip, Books and Music library, Music
  tab) are saved per account in `users.preferences` and followed on every device.
- Playback speed + skip intervals + sleep timer for books/podcasts. Chapter navigation. Music plays at normal
  speed, with shuffle and repeat inside the current album or playlist. There is still no queue to edit by hand:
  since phase 8 radio and autoplay can extend the queue with similar music, and nothing else changes it.
- One audio engine plays either a book or music. Starting music while a book is loaded saves the book's progress
  first and never resumes it automatically. Offline downloads cover books, albums, playlists and (phase 8b) Liked
  Songs and smart playlists as snapshots.
- **Passkeys**: "Sign in with a passkey" on the login page (and in the username autofill where the browser
  supports conditional UI), a Passkeys section in Account & security, "Use a passkey instead" in every step-up
  and on the MCP consent screen for admin scopes, admin removal in the user detail, and a skippable offer after
  invite or first-run sign-up. The WebAuthn code is one small hand-written module loaded on first use (no
  library, base64url converted by hand); options are fetched before the tap because Safari wants the prompt
  to start inside it. Shown only when the server reports passkeys for this host and the browser has WebAuthn.

### 8.1 Themes and responsive layout

Spec and as-built notes (shell components, tokens, breakpoints, per-screen rules and deviations in full):
[`THEMES-SPEC.md`](THEMES-SPEC.md). Approved mockups: [`mockups/themes/`](mockups/themes/).

- **Two themes, one set of data.** `modern` (default, dark, bottom tabs) and `classic` (top app bar, drawer,
  card grids, full-width player bar, Roboto). Each account picks one in Library → Account & security; the choice
  is `preferences.theme`. `classic` has a scheme, `classicScheme`: `light`, `dark` or `system` (default).
- **Applying it.** `apps/web/src/lib/theme.svelte.ts` resolves the scheme and sets `data-theme` and, for classic,
  `data-scheme` on the root element. It caches `{theme, scheme}` in `localStorage["sb.theme"]`; a small inline
  script in `app.html` applies it before first paint (no flash), and signed-out pages use the cached value.
- **Tokens.** Components use CSS variables only; do not add hex values to components. The palettes live in
  `apps/web/src/app.css`: a `[data-theme="modern"]` block (today's values), then
  `[data-theme="classic"][data-scheme="light|dark"]`. `--accent` is for fills; `--accent-text` is for
  accent-coloured text and icons (in classic light it is darker, `#a84a0a`). Text must meet 4.5:1 in every palette.
- **Breakpoints.** phone < 700 px, tablet 700–1099 px, desktop ≥ 1100 px. Content width is `--col` (720 px)
  on phone and `--page-max` (1280 px) from tablet up; reading pages (Account, Library settings, forms, book
  descriptions) stay at ~720 px. Layout is CSS media queries; `lib/ui/viewport.svelte.ts` only chooses which
  components to render (side nav, drawer, player bar).
- **Rules.** No third-party logos or artwork. No horizontal scrolling from 320 px up. Same routes, data and
  progress in both themes.

### Sticky position

The app scrolls inside `<main id="main">`, not the window, so SvelteKit's scroll restoration does not
apply. `lib/ui/scroll-memory.ts` (wired in the root layout) remembers `scrollTop` per history entry
(keyed by SvelteKit's history index), mirrors it to `sessionStorage["sb.scroll"]`, restores it on
back/forward and reload (waiting up to 3 s for async content to grow tall enough, and stopping if the
user scrolls) and starts a new link at the top.

- **Search** writes the settled query to `?q=` with `replaceState` (no history step per search) and keeps
  the last results per term (books, music, podcasts) in memory (`lib/search-cache.ts`): returning shows
  them at once, then refreshes quietly.
- **Music** lists (`Paged` with a cache key) keep what they loaded in memory per user, library and sort, so
  a return renders synchronously and refreshes behind it. The section is in `?tab=`; the library choice
  and the album and song sorts are in `sessionStorage["sb.music.view"]`.
- Books and podcasts lists are not cached: restore scrolls to the end of what has loaded so the list's
  infinite-scroll sentinel pulls more pages until the saved spot exists (or 3 s pass).

### Album requests (phase 7b)

Every entry point is hidden unless `GET /api/requests/config` says `enabled && canRequest` (approver
entry points: `canApprove`); `lib/requests/store.svelte.ts` reads it once per page load and fails closed.
Members get a "Request an album" row under Search results (query prefilled), a Requests link with a
"ready since you last looked" badge on Music (a `localStorage` timestamp per user, in try/catch) and a
My requests row on Library. Request search (`/music/requests/new`) is sticky like Search (`?q=` via
`goto(replace, reset: false)`, results cached per term). My requests (`/music/requests`) polls every 30 s
while a row is in flight. Approvers get `/admin/requests` (four tabs, bulk approve with `Selection`),
reached from the Library tab and the admin Requests tab, which also holds the Lidarr status card. Member
copy never says "Lidarr" or "MBID"; admin screens may.

### Personal music

Everything here is computed on the server, live, from the library, its tags and MusicBrainz data and each member's own
listening. Nothing is sent to a recommendation service and there is no background job. Likes, play history,
smart playlists and the home rows are private to the member; admins do not see them.

- **Liked Songs** is a system list backed by `track_likes`, not a row in `playlists`. Tracks the member can no longer
  reach are hidden, not deleted.
- **Music home rows**, from the member's plays: *Recently played* (distinct album, playlist, smart-playlist and Liked
  Songs contexts of the last 30 days), *Jump back in* (albums with 3+ plays in 60 days and none in the last 7),
  *Most played this month* (tracks with 2+ plays in 30 days), *Recently added* (newest albums) and *Rediscover* (liked
  or 5+ plays, nothing in 90 days, a shuffle seeded per member and day). Rows with fewer than 3 items are omitted;
  the result is cached for 60 s per member.
- **Smart playlists** are rules (genre, artist, album, title, year, plays, last played, added, liked, library, album
  type, duration; all/any; a sort and a limit up to 500) compiled by a pure function to parameterised SQL over a closed
  list of fields and operators, and evaluated when read. "Save as playlist" freezes the result into a normal playlist.
- **Radio** scores candidates (shared artist, genre overlap, album year, co-listening, likes, recent plays, jitter)
  and picks greedily with variety rules. Co-listening uses the member's own sessions, and the whole server only in
  aggregate: a pair of tracks counts only when **at least 3 different members** played both within one session, a
  threshold the SQL itself enforces, so one member's habits can never be read from another member's radio. Quality
  depends on tags and history; a sparse library falls back to genre and then to a random pick from the member's
  libraries.

### Connecting assistants

Not in the approved mockups: these screens reuse the sign-in card, the Account list rows, the bottom Sheet and the
admin tabs.

- **Consent** `/connect/authorize?request=<id>`: a card with no tab bar. Names the client and the host it returns to,
  lists scopes as a checklist (`library:read` ticked and locked), a warning line for write and admin scopes, a
  6-digit field (or a recovery code) only while an admin scope is ticked, then Allow / Cancel. Never frameable
  (`X-Frame-Options: DENY` plus CSP `frame-ancestors 'none'` on every HTML response). An unknown or expired request
  is a plain "This request has expired" page.
- **Sign-in `next`**: only a same-origin `/oauth/authorize?...` path is honoured, with a full page load, after sign-in,
  the two-factor step or forced enrolment.
- **Set password** `/reset/<token>`: public page for admin reset links and the new-user link from the MCP tools.
- **Account → Connected apps**: rows with name, scope chips, connected and last-used times, Disconnect behind a
  confirm sheet. Hidden when the server has assistants off.
- **Admin → Connections** (a fifth tab): everyone's connections, filter by person, Disconnect behind a confirm sheet.
- **Help** `/connect`: the `<origin>/mcp` address with a Copy button, Claude.ai, Claude apps and Claude Code
  how-tos, and what it can and can't do.

### Sharing a clip

Not in the approved mockups: the picker reuses the bottom Sheet, and My shares reuses the Account list rows.

- **What a link is.** A member picks a range of a song, episode, audiobook or sermon. The link plays that range and
  nothing else, to anyone, with no account. It lasts 30 days and the sharer or an admin can revoke it.
- **The server cuts the clip.** ffmpeg re-encodes the range to a small AAC `.m4a` with a short fade and no tags, so a
  link never hands out the original file, a presigned bucket URL or a publisher URL. Clips are a local cache
  (`<data dir>/shares`), rebuilt on demand and left out of backups.
- **Caps.** At least 5 seconds; by default at most 60 seconds of music or 5 minutes of speech. An admin can raise these to
  10 minutes of music (a whole song) and 2 hours of speech. 100 active links per member and 20 new links an hour.
- **The token** is 128 random bits and is stored in clear, so My shares can show the link again. Anyone who can read
  the database can open the clips, which they could already play.
- **When a link stops working:** expired, revoked, sharing switched off, the sharer disabled or without access, or the
  item gone. The public page then says the link has ended.
- **The public page** `/s/<token>` is server-rendered HTML with one small inline script allowed by its hash (it shows "Getting the audio ready…" while
  a started player waits for sound; the page works without it), a strict CSP, `noindex`, and its own per-IP
  rate limit. The service worker leaves `/s/` alone.
- **Playlist links.** A member can share one of their playlists (or Liked Songs) as one link. The link is a snapshot:
  the name and the songs as they were when it was made, so later edits and even deleting the playlist change nothing.
  Each song plays from the start up to the music cap (a whole song when the cap allows, with no fades). Songs are cut
  one at a time when first played, not when the link is made. A song the sharer can no longer reach shows as
  "Unavailable song" with no title. The page lists the songs, each with its own player; a small script, allowed by a
  CSP hash, plays them in order. An anonymous visitor can start at most 2 song cuts per link and 6 across all links,
  so members' own shares are never blocked.
- **The clip cache has a budget** (`SB_SHARE_CACHE_MAX_MB`, 4 GB by default): the least recently played clips are
  deleted first and are cut again if someone plays them. A clip nobody has played for 7 days
  (`SB_SHARE_CACHE_IDLE_DAYS`) is deleted too; its link keeps working.
- **Screens.** "Share a clip" in song and episode menus, on book and sermon pages and in both full-screen players
  opens a sheet with a two-handle slider, a preview and Create link. **Library → My shares** lists links with Copy and
  Revoke; **Admin → Shares** lists everyone's.

Details: [API.md](API.md#sharing-routessharests-routesshares-publicts), [OPERATIONS.md](OPERATIONS.md#snippet-sharing).

---

## 9. Deployment

Two supported targets, same image, same config. Either can sit behind Cloudflare.

### 9.1 Single Docker host

Compose file (in repo). `./data` on local disk (never NFS), `userns_mode: keep-id` under
rootless Podman, NPM and/or Tailscale in front. Upgrade: pull, restart; the server takes a
pre-migration backup, runs migrations, then serves.

### 9.2 Kubernetes

SQLite means **exactly one writer**, so the server is a singleton:

- `Deployment` with `replicas: 1` and **`strategy: Recreate`** (a rolling update would start a
  second pod on the same database). The OS file lock is a second line of defence, not the plan.
- **RWO PVC on block storage** (Longhorn RWO, Ceph RBD, a cloud provider's block-storage CSI). Never
  RWX/NFS/CephFS: SQLite locking is unreliable on network filesystems.
- `securityContext`: non-root uid/gid 1000, `fsGroup: 1000` (fixes volume ownership the
  way `keep-id` does on Podman), read-only root filesystem, `/tmp` and the transcode cache on
  `emptyDir`.
- Probes: `startupProbe` on `/healthz` with a generous budget (auto-restore + migrations run
  before the port opens), `livenessProbe` on `/healthz`, `readinessProbe` on `/readyz`.
- `terminationGracePeriodSeconds: 45` (the server finishes shutdown within one `SB_SHUTDOWN_DEADLINE_MS` deadline, default 25 s, of which an in-flight backup gets about 20 s; Compose's stop timeout is 30 s).
- Config from a `Secret` (S3 keys, `SB_SECRET_KEY`) + `ConfigMap`. Metrics via a
  `ServiceMonitor` when the Prometheus operator is present.
- **Losing the node or PVC is a normal recovery path:** a fresh PVC + `SB_AUTO_RESTORE=true`
  restores the newest verified backup from the bucket and rescans media. Up to 12 h of user
  state (progress, bookmarks) can be lost, as agreed.
- Readiness and a single replica: if `/readyz` fails, Kubernetes removes the only pod from
  the Service, a full outage. So readiness is `required` only for things that make the app
  unusable (DB). Bucket reachability is reported as **degraded**, not 503, so browsing and
  progress sync keep working during a bucket blip. Liveness never checks dependencies.
- Packaging: plain manifests under `deploy/k8s/` first (kustomize-friendly), Helm later if
  the project goes public.

### 9.3 Behind Cloudflare (proxy or Tunnel)

Playback never goes through Cloudflare: presigned URLs point at the bucket's own endpoint.
What does go through it is the API, the PWA, PWA downloads and PWA uploads. Constraints:

- **Request body limit, 100 MB on Free/Pro.** PWA upload chunks default to **50 MB**
  (configurable). Never send a whole file in one request.
- **~100 s origin timeout (HTTP 524) if no response starts.** Long work (scans, imports,
  metadata refresh, upload finalisation) runs as **background jobs**: the API returns a job id
  at once and the client polls (or gets an SSE/WebSocket update). Streamed downloads are fine
  because bytes flow immediately.
- **Large media through the CDN:** Cloudflare's terms limit serving disproportionate amounts
  of large media through its proxy. Presigned bucket URLs for playback avoid most of it. PWA
  offline downloads are the remaining case (the native app downloads straight from the
  bucket). Optionally route `/api/*/download` around Cloudflare (e.g. via Tailscale), or
  rate-limit it.
- **Client IP:** behind Cloudflare the real IP is `CF-Connecting-IP`. With a Tunnel the
  direct peer is `cloudflared`. Config `SB_CLIENT_IP_HEADER` (e.g. `cf-connecting-ip`) is
  honoured **only** when the request comes from a trusted proxy. Login rate limiting depends
  on getting this right.
- **No caching of the API:** every `/api` response sends `Cache-Control: no-store`. Hashed
  PWA assets are `immutable`. `index.html` and the service worker are `no-cache`.
- WebSockets work through Cloudflare. SSE needs `Cache-Control: no-cache` and periodic
  heartbeats so idle connections aren't cut.
- Cloudflare Access can protect the admin UI, but not the whole app, because the native
  app can't do Access logins easily.

### 9.4 Reverse-proxy-agnostic rules

- `SB_PUBLIC_URL` drives generated links. Trust `X-Forwarded-*` only from `SB_TRUSTED_PROXIES`.
- Works at a sub-path? **No.** Root of its own hostname only (simpler PWA scope and cookies).

---

## 10. Phases

| Phase                   | Scope                                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **0 Foundations**       | Repo, CI, container, config, S3 client, SQLite + migrations, backup/restore/verify, health/metrics                                       |
| **1 Auth**              | Users, invites, TOTP + recovery codes, sessions, library grants                                                                          |
| **2 Audiobooks**        | Book library, reconcile scan, probing, chapters, Audnexus metadata, presigned streaming, progress, bookmarks. **ABS import.** PWA player |
| **3 Music**             | Music library, tag-first scanning, optional MusicBrainz/CAA (off by default), artist/album/song browsing, playlists, play history. PWA offline downloads of books and music delivered with it |
| **4 Podcasts**          | Feeds, polling, stream/preserve modes, proxy for offline + http feeds, retention, progress. **4a server side is built** (feeds, SSRF-safe fetching, preserve, retention, video, discovery, follows, episode progress, ABS subscription import); **4b (the PWA) is built** |
| **5 Uploads**           | PWA chunked uploads through the server, quotas, user libraries; native presigned parts later. **5a server side is built** (see `docs/OPERATIONS.md#uploads-and-user-libraries`); **5b (the PWA Upload screen, "Your uploads" and the quota card) is built** |
| **6 Google Drive libraries** | Users an admin allows (*can connect Google Drive*) attach a Drive folder (own OAuth client, service account, or the server's app), scan it through the changes feed, play it through a proxy and upload into it with resumable sessions, on their own Google storage. A `Storage` adapter interface (S3, Drive) underneath. **Server (6a) and PWA (6b) are in the tree**; the Picker import (6c-2) is not built (see `docs/OPERATIONS.md#google-drive-libraries`) |
| **7 Transcoding**       | HLS profiles, cache                                                                                                                      |
| **Later**               | Lidarr (rclone mount + webhook), native Android app, OpenSubsonic API (read-only browse + stream), Litestream, public-hosting hardening  |

Phase 2 is the cut-over point from ABS.

---

## 11. Resolved decisions

| Question             | Decision                                                                              |
| -------------------- | ------------------------------------------------------------------------------------- |
| Lidarr               | Deferred. Manual adds for now                                                         |
| Podcasts             | Per-feed `stream` (default) or `preserve`, plus per-episode pin                       |
| Existing library     | Already in the bucket, same layout as ABS                                             |
| Who uploads          | Admins, `library_admin`, and grants with *can upload*, within per-user quotas (2.8.1) |
| First storage target | Any S3-compatible service (plain S3 API only, path-style option; Ceph RGW and MinIO must work) |
| License              | AGPL-3.0                                                                              |

Local development and CI use MinIO in Docker, so no real bucket is needed to run tests.
