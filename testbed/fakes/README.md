# testbed/fakes

One plain-HTTP Node 24 server (port 9100) that impersonates every external service SoundBucket calls in the test bed: Lidarr, MusicBrainz, Cover Art Archive, Audnexus, the iTunes podcast search, RSS feeds and podcast media. Google OAuth 2.0 and Drive v3 live under `/google/*`.

TLS is not done here: MusicBrainz and CAA are reached through a Caddy front (`https://fakes.testbed/musicbrainz/ws/2`, `https://fakes.testbed/coverart`) that proxies to `fakes:9100` over http.

No framework. TypeScript runs directly on Node 24 (type stripping, no build step). Runtime dependency: `@aws-sdk/client-s3`. `ffmpeg` must be on PATH (the image installs it); it generates every JPEG and MP3.

```
cd testbed/fakes && npm ci
npm start            # node src/main.ts
npm test             # node:test; the MinIO test needs rootless podman (skips itself if not available)
npm run typecheck
podman build -f testbed/fakes/Dockerfile -t sb-fakes .   # from the repo root
podman run --rm -p 9100:9100 sb-fakes
```

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `FAKES_PORT` | `9100` | listen port |
| `FAKES_PUBLIC_BASE` | `http://fakes:9100` | base embedded in feed, enclosure, cover and iTunes `feedUrl` values |
| `FAKES_CATALOG` | `testbed/fakes/catalog.json` (next to `src/`) | catalog file |
| `FAKES_S3_ENDPOINT` | unset | MinIO/S3 endpoint (path-style). Unset: `complete` answers 503 |
| `FAKES_S3_BUCKET` | `soundbucket` | bucket |
| `FAKES_S3_ACCESS_KEY_ID`, `FAKES_S3_SECRET_ACCESS_KEY` | empty | credentials |
| `FAKES_S3_REGION` | `us-east-1` | region |
| `FAKES_LIDARR_LIBRARY_PREFIX` | `music/` | key prefix of the Lidarr library in the bucket (`""` for the bucket root) |
| `FAKES_SB_URL` | `http://soundbucket:8080` | where webhooks go (`/api/hooks/lidarr`) |
| `FAKES_LIDARR_WEBHOOK_PASSWORD` | unset | Basic-auth password (user `lidarr`). Unset: webhooks are skipped (`{skipped:true}`) |
| `FAKES_LIDARR_API_KEY` | `sentinel-lidarr-api-key-0123456789abcdef` | required `x-api-key` for `/lidarr` |
| `FAKES_LIDARR_AUTO_COMPLETE_SECONDS` | `0` (off) | see Auto mode |
| `FAKES_PUBLIC_GOOGLE_BASE` | `https://fakes.testbed/google` | base of every server-to-server Google URL the fakes emit (resumable upload `Location`, JWT audience) |
| `FAKES_GOOGLE_CLIENT_ID` | `testbed-client-id.apps.googleusercontent.com` | the one OAuth client the fake knows |
| `FAKES_GOOGLE_CLIENT_SECRET` | a fixed dev default (see `src/config.ts`) | its secret; the test bed passes a random one per bed |
| `FAKES_GOOGLE_AUTO_CONSENT` | unset | `1`: the auth endpoint skips the consent page |
| `FAKES_STATE_DIR` | `/state` | where generated state lives (the service-account key). If not writable (local runs, tests) the fakes fall back to an OS temp dir and log the path. Mount a volume here to keep the key across container re-creations |
| `FAKES_GOOGLE_SERVICE_ACCOUNT` | `<FAKES_STATE_DIR>/google-service-account.json` | override path of the service-account key file (generated there if missing) |
| `FAKES_LOG` | `info` | `silent`, `error`, `info`, `debug` |

Server settings that go with these: `SB_LIDARR_URL=http://fakes:9100/lidarr`, `SB_LIDARR_ROOT_FOLDER=/music` (the webhook reports `/music/...` paths), and `FAKES_LIDARR_LIBRARY_PREFIX` = the music library's S3 prefix + `SB_LIDARR_LIBRARY_SUBFOLDER`. The server maps webhook paths to library-relative folders (`apps/server/src/lidarr/paths.ts`) and then adds the library prefix, so with a music library at prefix `music/` use `FAKES_LIDARR_LIBRARY_PREFIX=music/` and leave `SB_LIDARR_LIBRARY_SUBFOLDER` empty. That way the scoped scan lands on the folder `complete` wrote to.

## Routes

| Route | Notes |
|---|---|
| `GET /__health` | `{ok:true}` |
| `/lidarr/api/v1/...` | needs `x-api-key`, else 401. `system/status`, `rootfolder` (`/music`), `qualityprofile` (`Any`), `metadataprofile` (`Standard`), `album/lookup?term=` (free text on title/artist, or `lidarr:<release-group mbid>`; `images: []`), `GET album?foreignAlbumId=`, `POST album`, `PUT album/monitor`, `POST command` (`AlbumSearch`), `GET queue`, `GET history?albumId=` |
| `/musicbrainz/ws/2/release/<releaseMbid>` | JSON; `release-group{id,primary-type}`, `artist-credit`, `date`, `track-count`; 404 unknown |
| `/musicbrainz/ws/2/release-group/<mbid>` | JSON with `primary-type`, `first-release-date`, `artist-credit`, `genres[{name,count}]` |
| `/musicbrainz/ws/2/artist/<mbid>` | JSON with `genres` |
| `/musicbrainz/ws/2/release?query=release:"T" AND artist:"A"` | score 100 for an exact normalised (case/punctuation-insensitive) title+artist match, else `releases: []` |
| `/coverart/release/<id>/front-500`, `/coverart/release-group/<id>/front-500` | real 500x500 JPEG, different colour per album, never redirects (`front`, `front-250`, `front-1200` also work) |
| `/audnexus/books/<asin>?region=` | Audnexus book JSON; 404 unknown ASIN |
| `/itunes/search?term=&media=podcast&entity=podcast&limit=&country=` | substring match on title or author; `feedUrl` = `${FAKES_PUBLIC_BASE}/feeds/<id>.xml` |
| `/feeds/<id>.xml` | RSS 2.0 + itunes, newest first, ETag + Last-Modified, 304 on `If-None-Match` / `If-Modified-Since` |
| `/feeds/<id>/cover.jpg` | JPEG |
| `/media/<podcastId>/<guid>.mp3` | real MP3; `Range` (206), open and suffix ranges, `HEAD`, 416, `Accept-Ranges: bytes` |
| `/google/*` | fake Google OAuth + Drive, see the Google section |

Every non-`/__` request is kept in an in-memory call log (last 200: method, path, status; no keys).

## Control API

- `POST /__control/reset` restores all in-memory state: Lidarr held set, queue, history, call log, podcast episodes. It does **not** delete MinIO objects that `complete` uploaded (the response says so). `?purge=1` deletes objects under `FAKES_LIDARR_LIBRARY_PREFIX` that carry the `x-amz-meta-sbfakes: 1` marker the fakes set on upload; nothing else in the bucket is touched.
- `GET /__control/state` held albums (`monitored`, `trackFileCount`, `totalTrackCount`), queue, call log, podcasts with episode counts, config summary (no secrets).
- `POST /__control/podcast/<id>/new-episode` body optional `{title?, seconds?}`; prepends an episode with a fresh guid and `pubDate` now, bumps ETag and Last-Modified. Returns the episode.
- `POST /__control/lidarr/grab/<albumMbid>` the album must be held (requested or seeded). Adds a queue record (`downloading`, `size`, `sizeleft = size/2`), a `grabbed` history record and sends a `Grab` webhook. 409 if not held, 404 if not in the catalog.
- `POST /__control/lidarr/complete/<albumMbid>` the import. Generates one MP3 per catalog track, tags it, uploads to MinIO at `${PREFIX}<Artist>/<Album> (<year>)/<NN> - <Title>.mp3`, sets `trackFileCount = totalTrackCount`, clears the queue entry, adds a history record and sends a `Download` webhook. Returns `{uploaded:[keys], webhook:{status}}` (`{skipped:true}` or `{error}` otherwise). 409 if not held, 503 if no S3 endpoint.

Catalog `seeded` albums start as fully imported in Lidarr (requesting one goes straight to `imported`); `requestable` albums are known to the lookup but not held. Note the files of `seeded` albums are **not** in the bucket: the seeder (other session) writes them.

### Webhook

`POST ${FAKES_SB_URL}/api/hooks/lidarr`, `content-type: application/json`, `authorization: Basic base64("lidarr:" + FAKES_LIDARR_WEBHOOK_PASSWORD)`. No Origin or CSRF header is needed: the route is `config: {public: true}` and the CSRF rule in `apps/server/src/http/session.ts` only applies to cookie-authenticated requests. Payload fields: `eventType` (`Grab` / `Download`), `instanceName: "Lidarr"`, `applicationUrl`, `artist{id,name,path,mbId}`, `albums[{id,mbId,title,releaseDate}]` (`Download` also carries `album`), `trackFiles[{id,path,quality,size}]` (`Download`), `isUpgrade:false`, `downloadClient`, `downloadClientType`, `downloadId`. `trackFiles[].path` is `/music/<Artist>/<Album> (<year>)/<NN> - <Title>.mp3`; `artist.path` is `/music/<Artist>`. The server matches requests by `albums[].id` (the Lidarr album id) and `albums[].mbId` (the release-group MBID).

### Auto mode

With `FAKES_LIDARR_AUTO_COMPLETE_SECONDS=N` (N > 0), an `AlbumSearch` command, or `POST album` with `addOptions.searchForNewAlbum: true`, schedules `grab` 1 s later and `complete` N seconds after the search (at least 1.1 s). One lifecycle per album at a time. No control calls are needed.

## Google (`/google/*`)

A fake Google OAuth 2.0 and Drive v3, ported from the in-process `apps/server/test/helpers/fake-drive.ts`. It needs the `google` section of `catalog.json` (without it `/google/*` answers 404).

### Routes

| Real URL | Fake route | Notes |
|---|---|---|
| `authUrl` | `GET /google/o/oauth2/v2/auth` | browser-facing consent page, see below |
| `tokenUrl` | `POST /google/token` | form body. `authorization_code` (PKCE S256 verified, `redirect_uri` must match, code is single use), `refresh_token`, and `urn:ietf:params:oauth:grant-type:jwt-bearer` for the service account. Client credentials in the body or as Basic auth. Errors: `invalid_client` (401), `invalid_grant` (400) |
| `revokeUrl` | `POST /google/revoke` | `token=` a refresh or access token; 200 `{}`, or 400 `invalid_token` if unknown. Revoking a refresh token also kills the access tokens issued from it |
| `driveApi` | `/google/drive/v3/about`, `files` (list, `POST` create), `files/<id>` (get, `PATCH`, `alt=media` with `Range`/`HEAD`), `drives`, `changes/startPageToken`, `changes` | `q` supports `'<id>' in parents`, `'root' in parents`, `trashed`, `name`, `mimeType`, `sharedWithMe`, `appProperties has {...}`; `fields` masks, `pageSize`/`pageToken`, `corpora=drive&driveId=` |
| `driveUpload` | `POST /google/upload/drive/v3/files?uploadType=resumable`, then `PUT <Location>` | `Location` is absolute on `FAKES_PUBLIC_GOOGLE_BASE` and has `upload_id`. A non-final chunk commits whole 256 KiB blocks only: `308` + `Range: bytes=0-N`; the final chunk answers `200` with the file. `Content-Range: bytes */total` asks for the status |

Access tokens last an hour, honour revoke/expire, and respect scopes: a token with only `drive.file` sees only files its own client created; `drive.readonly` cannot write. A service account cannot create files outside a shared drive (`403 storageQuotaExceeded`), as with real Drive.

### Consent page

`GET /google/o/oauth2/v2/auth?client_id&redirect_uri&response_type=code&scope&access_type=offline&prompt&code_challenge&code_challenge_method=S256&state` renders a small HTML page with the fake account, the scopes and Allow / Deny buttons. Allow answers `302` to `redirect_uri?code=...&state=...&scope=...`; Deny to `redirect_uri?error=access_denied&state=...`.

The form `action` is empty (it posts back to the URL the browser used) and the page has no absolute links, so it works through any host and port (for example the Caddy front on `https://<host>:8443`). `FAKES_PUBLIC_GOOGLE_BASE` is only for server-to-server URLs.

Validation: unknown `client_id` or a bad `redirect_uri` is a `400` page; the rest redirect to `redirect_uri` with `error=` (`unsupported_response_type`, `invalid_scope` for scopes outside Drive/openid/email/profile, `invalid_request` for a missing challenge, method other than `S256`, `access_type` other than `offline`/`online`, or a `prompt` other than `none`/`consent`/`select_account`; `prompt=none` gives `consent_required`). `access_type=offline` is what yields a refresh token.

Auto mode for headless agents: add `&auto=1` to the auth URL, or set `FAKES_GOOGLE_AUTO_CONSENT=1`, and the endpoint redirects immediately with a code (no page, no click).

### OAuth client and matching server settings

The fake knows one client: `FAKES_GOOGLE_CLIENT_ID` / `FAKES_GOOGLE_CLIENT_SECRET`. The server must use the same: set `SB_DRIVE_CLIENT_ID` to the same value as `FAKES_GOOGLE_CLIENT_ID`, and `SB_DRIVE_CLIENT_SECRET` to the same value as `FAKES_GOOGLE_CLIENT_SECRET` (the test bed generates a secret per bed). The server's Google URLs must point at the fakes, over https through the Caddy front, using the server's overrides: `SB_GOOGLE_AUTH_URL=https://<browser-host>:8443/google/o/oauth2/v2/auth`, `SB_GOOGLE_TOKEN_URL=https://fakes.testbed/google/token`, `SB_GOOGLE_REVOKE_URL=https://fakes.testbed/google/revoke`, `SB_GOOGLE_DRIVE_API_URL=https://fakes.testbed/google/drive/v3`, `SB_GOOGLE_DRIVE_UPLOAD_URL=https://fakes.testbed/google/upload/drive/v3`, and `SB_GOOGLE_ALLOW_PRIVATE=true` (test beds only). `FAKES_PUBLIC_GOOGLE_BASE` must equal the token/upload base the server uses, minus the endpoint: the upload session URI is checked against the configured upload host.

### Service account

No key is committed to the repository. On first start the fakes generate an RSA-2048 keypair and write a standard key file to `${FAKES_STATE_DIR}/google-service-account.json` (mode 0600): `type`, `project_id` (`sb-testbed-project`), `private_key_id` (`testbed-key-0001`), `private_key`, `client_email` (`sb-testbed@sb-testbed-project.iam.gserviceaccount.com`), `client_id`, `auth_uri`, `token_uri` (`${FAKES_PUBLIC_GOOGLE_BASE}/token`) and a `_testbed_warning` field. Later starts reuse the file, so the key survives restarts as long as the state dir does (in the image `/state` is not a volume: a re-created container gets a new key unless you mount one). The log line at start says which path was used.

**The seeder fetches it with `GET /__control/google/service-account.json`** (the full key; it is test-only) and uploads it to SoundBucket as the service-account / BYO credential. Re-fetch it after the fakes container is re-created. The server signs an RS256 JWT with `aud` = its configured token URL; the fake verifies signature, issuer (`client_email`), expiry and audience (`${FAKES_PUBLIC_GOOGLE_BASE}/token`, or the URL the request arrived on) and issues an access token with the requested scopes. The key's own `token_uri` is not used by the server. `GET /__control/state` never includes the key.

### Seed data (`catalog.json` `google`)

Account `testbed.user@example.test` (`Testbed User`). My Drive: folder `SoundBucket Test` (id `testbed-root-soundbucket-test`, marked `sharedWithMe` so the service-account folder browser finds it) with `Audiobooks/<author>/<title>/`, `Music/<artist>/<album (year)>/`, `Podcasts/<show>/`, 7 small real MP3s. Music files carry the tags in the table below (plus a cover); audiobooks carry `asin`; podcasts carry title/artist/album. Shared drive `Testbed Shared Drive` (id `testbed-shared-drive`) with folder `SoundBucket Shared` (id `testbed-shared-soundbucket`) and one track. Ids are deterministic (`testbed-fld-...`, `testbed-fil-...`), so a seeder can configure a library root by id.

### Control API (Google)

- `POST /__control/google/fault` queues a fault, consumed one request at a time. Body `{preset | status [, reason], match?, times?, headers?, body?}`. Presets: `rate_limit` (429 `rateLimitExceeded`), `user_rate_limit`, `expired_token` (401 `authError`), `quota_exceeded` (403), `daily_limit`, `storage_full`, `download_quota`, `gone` (410), `server_error` (503). `match` is a regex on `METHOD /path` without the `/google` prefix (default: any `/drive/` or `/upload/` request, so token calls are not hit). Transport faults: `{"kind":"cut-media","bytes":N,"times":T}` (reset mid-stream), `{"kind":"cut-upload","commitBytes":N}`, `{"kind":"media-delay","ms":N}`.
- `POST /__control/google/file` body `{name, parent?, seconds?, text?, contentBase64?, mimeType?}`: adds a file (default: a short tagged MP3) to a folder, given by id or a path below the seed folder (`Podcasts/The Fictional Hour`, default the seed folder). It lands in the changes feed.
- `POST /__control/google/expire-tokens`, `revoke-grants` (every refresh token), `expire-sessions` (resumable sessions 404), `expire-change-tokens` (page tokens 410), `clear-faults`.
- `GET /__control/google/service-account.json` returns the service-account key file (see above).
- `GET /__control/state` has a `google` object: files, shared drives, token counts and a few masked token samples (never full tokens, never secrets), pending faults.
- `POST /__control/reset` restores the Google seed: files, tokens, codes, sessions, faults. Page tokens issued before the reset answer `410`.

```
B=http://localhost:9100
curl -i "$B/google/o/oauth2/v2/auth?client_id=testbed-client-id.apps.googleusercontent.com&redirect_uri=http://127.0.0.1:1/cb&response_type=code&scope=https://www.googleapis.com/auth/drive&access_type=offline&prompt=consent&code_challenge=XXXX&code_challenge_method=S256&state=s&auto=1"
curl -X POST $B/__control/google/fault -H 'content-type: application/json' -d '{"preset":"rate_limit"}'
curl -X POST $B/__control/google/file -H 'content-type: application/json' -d '{"name":"new.mp3","parent":"Podcasts/The Fictional Hour","seconds":3}'
```

## Tags the seeder must write

The scanner lower-cases ffprobe tag keys. Music keys are further reduced to letters and digits (`tagKey` in `apps/server/src/scan/music-tags.ts:54`), so `MusicBrainz Album Id`, `MUSICBRAINZ_ALBUMID` and `musicbrainz_albumid` are equivalent. Aliases are at `music-tags.ts:57-78`.

### Music (ID3v2.4 TXXX frames when written with ffmpeg `-metadata "<Name>=<value>"`)

| Tag name (as `complete` writes it) | Normalised key | Value |
|---|---|---|
| `MusicBrainz Release Group Id` | `musicbrainzreleasegroupid` | album `mbid` |
| `MusicBrainz Album Id` | `musicbrainzalbumid` | album `releaseMbid` |
| `MusicBrainz Artist Id` | `musicbrainzartistid` | artist `mbid` |
| `MusicBrainz Album Artist Id` | `musicbrainzalbumartistid` | artist `mbid` |
| `MusicBrainz Recording Id` (optional) | `musicbrainzrecordingid` | any UUID |

Plus the plain tags `title`, `artist`, `album_artist`, `album`, `track` (`n/N`), `disc` (`1/1`), `date` (the year). Do **not** write `genre` if MusicBrainz genre enrichment should be exercised: genres from MusicBrainz only go to tracks with no tag genres. `complete` also embeds a front cover (`-map 1:v`, `-c:v copy`, `title=Cover`).

### Audiobooks

The ASIN is read from the tag **`asin`** (preferred) or **`audible_asin`**, exact lower-cased key, from the first audio file of the book: `apps/server/src/scan/metadata.ts:100` (`asin: pick(firstTags, "asin", "audible_asin")`); the scanner then calls Audnexus when one is configured and an ASIN is present (`apps/server/src/scan/scanner.ts:814-816`).

- MP3: `ffmpeg ... -metadata asin=B0TESTAB01` (ID3 TXXX `asin`; verified with ffprobe).
- M4B/MP4: `ffmpeg ... -movflags use_metadata_tags -metadata asin=B0TESTAB01` (without `use_metadata_tags` the mp4 muxer drops unknown keys).

Audnexus only fills fields that are still empty (`fillFromAudnexus`, `src/scan/audnexus.ts`), so leave `description`/`comment`, `narrator`/`composer`, `series`, `date`/`year`, `language` and `subtitle` unset (and keep narrator/series out of the folder name) to see the enrichment. Title and author are never overwritten.

## Catalog

`catalog.json` (schema agreed with the test-bed session; fields may be added, never renamed): 3 artists, 3 `seeded` albums, 4 `requestable` albums (one EP; `Sunday's Child & Other Tales` needs URL-encoding), 2 audiobooks (`B0TESTAB01`, `B0TESTAB02`; extra optional field `year`), 3 podcasts (`the-fictional-hour`, `gadget-grumbles`, `slow-river-stories`). All names are invented and all MBIDs are fake-but-valid v4 UUIDs.

## curl examples

```
K=sentinel-lidarr-api-key-0123456789abcdef; B=http://localhost:9100
curl $B/__health
curl -H "x-api-key: $K" "$B/lidarr/api/v1/album/lookup?term=neon"
curl "$B/musicbrainz/ws/2/release-group/d4a7f0c5-6e8b-41c4-9f9d-5a0c4b3e2d64?inc=artist-credits+genres&fmt=json"
curl -o cover.jpg $B/coverart/release-group/d4a7f0c5-6e8b-41c4-9f9d-5a0c4b3e2d64/front-500
curl "$B/audnexus/books/B0TESTAB01?region=us"
curl "$B/itunes/search?term=fictional&media=podcast&entity=podcast&limit=5&country=US"
curl -i $B/feeds/the-fictional-hour.xml
curl -i -H "Range: bytes=0-99" $B/media/the-fictional-hour/fh-001.mp3
curl $B/__control/state
curl -X POST $B/__control/podcast/the-fictional-hour/new-episode -H 'content-type: application/json' -d '{"title":"Hello","seconds":8}'
curl -X POST $B/__control/lidarr/grab/3a03f6cb-2e4b-47ca-8f5d-b06cab9e8dca
curl -X POST $B/__control/lidarr/complete/3a03f6cb-2e4b-47ca-8f5d-b06cab9e8dca
curl -X POST "$B/__control/reset?purge=1"
```

## Tests

`npm test` runs `test/google.test.ts` (consent page incl. relative form action under other Host headers, code+PKCE, refresh, revoke, service-account JWT, Drive list/media/Range/resumable upload/changes, faults, state, reset), `test/routes.test.ts` (every route shape, Range, 304, reset, new-episode) and `test/complete.test.ts`, which starts a throwaway rootless-podman MinIO (`sbfakes-test-minio-*`, random host port, removed afterwards; image via `FAKES_TEST_MINIO_IMAGE`, default `docker.io/chainguard/minio:latest`), runs grab and complete, reads the objects back and checks the tags and cover with `ffprobe`, captures the webhooks with a local listener, validates their shape with a mirror of the server's zod `WebhookPayload` (not exported from the server) and runs the server's own `mapLidarrPaths` on them, and covers `?purge=1` and auto mode. It skips itself with a message when podman is unavailable.
