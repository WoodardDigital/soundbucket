# SoundBucket local test bed

One command builds SoundBucket from this checkout and runs it with every feature on, against local stand-ins for
everything it talks to. No live service, real bucket or cluster is involved.

```sh
npm run testbed:test    # build, boot, seed, run every suite, tear down (exit code = result)
npm run testbed:up      # build, boot, seed, print URLs and credentials; leaves it running
npm run testbed:down    # remove containers, network and volumes (keeps the fixture cache)
npm run testbed -- status | logs [service] [--follow] | reset | summary | totp [user]
npm run testbed -- test --keep          # leave the bed running afterwards
npm run testbed -- test --skip-e2e      # API suite only
npm run testbed -- test --only=06       # one API test file (prefix match), e.g. 06-podcasts
npm run testbed -- test --live          # skip every test that writes state (see "Against a live server")
```

**Network exposure.** The bed is a dev tool with fixed test logins and two-factor off. SoundBucket's TLS origin
(`8443`), its media endpoint (`9443`) and the plain port are reachable from your LAN, so phones and the emulator can
use them. MinIO, its console and the fakes' unauthenticated control API are bound to `127.0.0.1` only. Run it on a
trusted network only.

Timings on the development machine (rootless Podman, warm image cache): clean `testbed:test` about 100 s (image
build about 40 s, seeding 10 s, API suite 30 to 50 s, Playwright 2 s); `testbed:test` on a running bed about 40 s.

## Requirements

- Rootless Podman with its Docker-compatible socket (`systemctl --user enable --now podman.socket`), and the `docker`
  CLI with the compose plugin. `run.mjs` sets `DOCKER_HOST=unix://$XDG_RUNTIME_DIR/podman/podman.sock` when it is not
  set. Images: `chainguard/minio`, `chainguard/minio-client`, `library/caddy:2.10.2-alpine`, and `node:24-bookworm-slim`
  for the two builds.
- `ffmpeg` on the host (fixtures are generated locally) and Node 24 (the repo's `npm ci` done).
- For the Playwright smoke: Playwright's Chromium, or a system Chromium (found on `PATH`, or `PW_CHROMIUM=/path`).

## What runs

| Service                    | What                                                                                                                                                                                                                                                | Host port (default; the next free one if busy)             |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `soundbucket`              | `soundbucket:testbed`, built from this checkout                                                                                                                                                                                                     | plain HTTP `8080` (bind `TESTBED_BIND`, default `0.0.0.0`) |
| `caddy`                    | TLS front with its internal CA: SoundBucket (`SB_PUBLIC_URL`) plus the fake Google consent page under `/google/`; MinIO (`SB_S3_ENDPOINT`); `https://fakes.testbed` (container network only) for MusicBrainz, CAA and Google server-to-server calls | `8443`, `9443`                                             |
| `minio` + `create-buckets` | buckets `soundbucket-media` and `soundbucket-backups`                                                                                                                                                                                               | S3 `9300`, console `9301`                                  |
| `fakes`                    | `testbed/fakes` (owned by the fakes work, see its README): Lidarr, MusicBrainz, Cover Art Archive, Audnexus, iTunes search, RSS feeds and enclosures, Google OAuth + Drive, and the `/__control/*` API                                              | `9100`                                                     |

The ports, the host and the Lidarr library id are chosen at the first `up` and kept in `.state/settings.json`.
Overrides: `TESTBED_HOST`, `TESTBED_PORT`, `TESTBED_TLS_PORT`, `TESTBED_S3_TLS_PORT`, `TESTBED_MINIO_PORT`,
`TESTBED_CONSOLE_PORT`, `TESTBED_FAKES_PORT`, `TESTBED_BIND`, `TESTBED_PROJECT` (compose project, default
`sbtestbed`), `TESTBED_GOOGLE_AUTO_CONSENT=0` (show the fake Google consent page instead of auto-approving).

### Addressing and TLS

`TESTBED_HOST` defaults to the machine's LAN IPv4 address. Both `SB_PUBLIC_URL` (`https://<host>:8443`) and the media
endpoint (`https://<host>:9443`) live on it, because presigned stream URLs are signed for that host: the same URL then
works on the host, a phone on the LAN and the Android emulator, and SoundBucket itself reaches MinIO through the
published port. `localhost` is refused for that reason (inside the container it is the container). The Caddy root CA
is exported to `.state/ca.crt`; SoundBucket trusts it through `NODE_EXTRA_CA_CERTS`.

Cookie sign-in must use the TLS origin (the CSRF rule compares `Origin` with `SB_PUBLIC_URL`). The plain port is for
bearer-token API calls and health checks.

### Everything that is on

Uploads (5 MiB chunks) and user libraries (`users/`), podcasts with directory search (fake iTunes) and polling every
30 s, MusicBrainz + Cover Art Archive enrichment (every minute), Audnexus, MCP with admin tools, backups to the
`soundbucket-backups` bucket, `/metrics` with a token, Lidarr requests (fake Lidarr auto-imports 3 s after a search
and calls the webhook), Google Drive in all three production modes (Google sign-in with the `drive` scope, service
account, own client) against the fake Google through the test-only `SB_GOOGLE_*` overrides
([OPERATIONS.md](../docs/OPERATIONS.md)). `SB_REQUIRE_TOTP=none`; the `ops` admin has two-factor on.

Lidarr needs an existing music library at boot, so `up` boots without it, seeds the music library, then recreates the
SoundBucket container with `SB_LIDARR_*` (`SB_LIDARR_LIBRARY_ID` = the music library, root folder `/music`, no
subfolder, fakes upload under the library prefix `Music/`).

## Seeded data (`seed.mjs`)

Idempotent: everything is looked up before it is created and identical objects are not re-uploaded, so a second
`up` (or `node testbed/seed.mjs` on a running bed) changes nothing. Fixtures are generated with ffmpeg into
`.state/fixtures` (cached by a hash of the catalog and the fixture code).

- Users: `admin` (admin), `alice` (member: every library, downloads, uploads, 2 own libraries, Drive allowed, requests
  `auto`), `bob` (second member: music without downloads and podcasts only, requests `approval`, no Drive), `ops`
  (admin with two-factor; `npm run testbed -- totp ops` prints a code). Passwords are in `.state/credentials.json` and
  in the summary.
- Libraries: `Audiobooks` (book), `Music` (music, also the Lidarr library), `Podcasts` (podcast), alice's
  `Alice Uploads` (user library), the admin's `Drive Music (service account)` on the fake Drive.
- Music: every `seeded` album of `fakes/catalog.json`, tagged with the catalog's MusicBrainz ids (release group,
  release, artist) and no genre (MusicBrainz genres fill them); the first with an embedded cover, the second with
  `folder.jpg`, the last without year (enrichment fills it); plus a Various Artists compilation and a two-disc album
  in `CD1`/`CD2` folders.
- Audiobooks: the first catalog book as an m4b with chapters and its ASIN (`asin` tag, `use_metadata_tags`), the
  second as a three-file mp3 book. No narrator, description or year, so Audnexus fills them.
- Podcasts: every catalog feed (`http://fakes:9100/feeds/<id>.xml`), followed by alice.
- alice: a `Testbed Mix` playlist, two liked tracks, progress on a book.
- Drive: the admin's service-account connection (the key is fetched from the fakes' control API every time, never
  read from disk or kept in the repo) and a Drive music library on `SoundBucket Test/Music`.

## Suites

`node testbed/run.mjs test` runs, in order:

1. The API contract suite, `tests/api/*.test.mjs` (node:test, no dependencies), over real HTTPS against the bed.
2. The Playwright smoke `apps/web/e2e/testbed.spec.ts` (sign in as alice in the PWA, play a book through presigned
   media, open Music and Podcasts, no page errors). Chromium trusts the bed's leaf keys by hash
   (`--ignore-certificate-errors-spki-list`) so the service worker registers too. The original first-run smoke
   (`apps/web/e2e/run.mjs` + `smoke.spec.ts`, setup token and TOTP enrolment) is unchanged.

### Against a live server

The API suite takes its target from the environment, so it can run read-only against any server:

```sh
BASE_URL=https://soundbucket.example SB_ADMIN_USER=... SB_ADMIN_PASSWORD=... [SB_ADMIN_TOTP_SECRET=...] \
SB_MEMBER_USER=... SB_MEMBER_PASSWORD=... TESTBED_LIVE=1 node --test --test-concurrency=1 'testbed/tests/api/*.test.mjs'
```

`TESTBED_LIVE=1` skips every test marked destructive (anything that writes server state beyond the caller's own
sign-ins); tests that need the fakes, the seeded fixtures or `docker exec` skip themselves. On the bed,
`run.mjs test --live` passes 25 and skips 25.

## Coverage (feature → test)

Files are in
`tests/api/` unless noted; E2E is `apps/web/e2e/testbed.spec.ts`.

| Inventory section                                                                                                       | Feature                                                                                                                                                                                                                                                                             | Test                                  | Status                                                                               |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------ |
| §1 Layout / boot / guards, Login                                                                                        | Signed-out redirect to `/login`, sign-in form                                                                                                                                                                                                                                       | E2E                                   | covered                                                                              |
| §1 Home                                                                                                                 | continueListening, recentlyAdded, shortcuts (book, album), newEpisodes, hidden episodes per user                                                                                                                                                                                    | 03 progress, 04 plays, 06 new episode | covered                                                                              |
| §1 /books, /books/[id]                                                                                                  | list, search, detail, chapters (m4b), multi-file book, cover                                                                                                                                                                                                                        | 03 books                              | covered                                                                              |
| §1 /search                                                                                                              | music search, podcast search, book `q`                                                                                                                                                                                                                                              | 03, 04, 06                            | covered                                                                              |
| §1 /podcasts, /podcasts/[id]                                                                                            | discover (iTunes fake), add (adder manages), blocked feed URL, delete, follow/unfollow, episodes paging, unplayed filter                                                                                                                                                            | 06                                    | covered                                                                              |
| §1 Podcasts: preserve mode, retention, pin, clear, video + audio extraction                                             |                                                                                                                                                                                                                                                                                     |                                       | **gap** (no video feed; preserve not exercised)                                      |
| §1 Music: albums, artists, genres, songs, album detail, multi-disc, compilation, covers (embedded, folder.jpg)          |                                                                                                                                                                                                                                                                                     | 04                                    | covered                                                                              |
| §1 Liked songs, playlists (CRUD, order, cover), smart playlists (preview, create, reshuffle, freeze), music home, radio |                                                                                                                                                                                                                                                                                     | 04                                    | covered                                                                              |
| §1 /music/requests                                                                                                      | config per mode, search, approval + reject, auto request, watcher join, grab → import → album appears, already-in-library, webhook auth                                                                                                                                             | 07                                    | covered (retry/stalled/cancel: **gap**)                                              |
| §1 /library/account                                                                                                     | sessions list/revoke, preferences, TOTP enrol/disable, recovery codes                                                                                                                                                                                                               | 02                                    | covered                                                                              |
| §1 /library/upload                                                                                                      | chunked multi-part upload, out-of-order parts, bad part size, resume info, commit + targeted scan, quota, delete group, abort, upload_forbidden                                                                                                                                     | 05                                    | covered                                                                              |
| §1 /admin users, invites, bandwidth, libraries, grants                                                                  | users list, admin label privacy, invites (create, check, accept with grants, revoke), password reset link, disable, usage, library create/rename/overlap/delete, grants                                                                                                             | 02, 08                                | covered                                                                              |
| §1 DeleteLibrarySheet: purge                                                                                            |                                                                                                                                                                                                                                                                                     |                                       | **gap**                                                                              |
| §1 /library/drive, /drive/connect                                                                                       | Google sign-in (mode C) OAuth dance, own client (mode A), service account (mode B), folder browser, folder check, Drive book and music libraries, scan, proxy stream with Range, isolation, disconnect                                                                              | 10                                    | covered                                                                              |
| §1 Drive uploads, Drive podcast libraries, Drive sharing, fault injection (fakes `/__control/google/fault`)             |                                                                                                                                                                                                                                                                                     |                                       | **gap**                                                                              |
| §1 Themes, chrome, classic layout                                                                                       | stored `theme` preference only                                                                                                                                                                                                                                                      | 02 preferences                        | partial                                                                              |
| §2 Player                                                                                                               | book playback starts and advances (presigned media through the TLS front)                                                                                                                                                                                                           | E2E                                   | partial (music queue, episode engine, video: **gap**)                                |
| §3 Offline & downloads                                                                                                  | download proxy Range/206/416/ETag/attachment, `canDownload` refusal, episode `?dl=1`, presigned Range                                                                                                                                                                               | 03, 04, 06                            | covered (`?bg=1`, `too_many_downloads` cap: **gap**)                                 |
| §4 Sync & caching                                                                                                       | progress last-write-wins, `updatedSince`, bookmarks with tombstones, `POST /api/sync` (books, episodes, unknown ids)                                                                                                                                                                | 03, 06                                | covered                                                                              |
| §5 Auth                                                                                                                 | cookie + CSRF, device bearer, logout, MFA login, wrong code, recovery code single use, invites, password reset, disabled user                                                                                                                                                       | 02                                    | covered (first-run `/api/setup`: original smoke only; rate-limit responses: **gap**) |
| §6 Preferences                                                                                                          | PATCH and read back across sessions, wrong library kind                                                                                                                                                                                                                             | 02                                    | covered                                                                              |
| §7.2 to 7.5 Admin, quotas, usage, Lidarr status                                                                         |                                                                                                                                                                                                                                                                                     | 02, 05, 07, 08                        | covered                                                                              |
| §7.6 Upload protocol                                                                                                    |                                                                                                                                                                                                                                                                                     | 05                                    | covered                                                                              |
| §7.7 Drive connect end to end                                                                                           |                                                                                                                                                                                                                                                                                     | 10                                    | covered (app flow `client: "app"` + `/confirm`: **gap**)                             |
| Health, readiness, metrics (token), client error reports, version                                                       |                                                                                                                                                                                                                                                                                     | 01                                    | covered                                                                              |
| Backups (create, list, verify), `config check`, `storage check`, `lidarr status` CLI                                    |                                                                                                                                                                                                                                                                                     | 08 (via `docker exec`)                | covered (restore: **gap**)                                                           |
| MusicBrainz + Cover Art Archive enrichment (year, genres)                                                               |                                                                                                                                                                                                                                                                                     | 04                                    | covered                                                                              |
| Audnexus by ASIN                                                                                                        |                                                                                                                                                                                                                                                                                     | 03                                    | covered                                                                              |
| MCP                                                                                                                     | discovery, dynamic registration, authorize with a cookie session, consent, PKCE token, `initialize`, `tools/list` (no admin tools for members, no delete tools), `whoami`, `search`, MCP token refused on `/api`, revoke; admin scope with a fresh TOTP code, `admin_server_status` | 09                                    | covered (write tools, refresh rotation: **gap**)                                     |
| Multi-user isolation                                                                                                    | books, playlists, likes, uploads, podcast feed URL, Drive library, hidden episodes, progress                                                                                                                                                                                        | 03, 04, 05, 06, 10                    | covered                                                                              |
| `/.well-known/assetlinks.json` (`SB_ANDROID_CERT_SHA256`)                                                               |                                                                                                                                                                                                                                                                                     |                                       | **gap** (set `TESTBED_ANDROID_CERT_SHA256` to serve it)                              |

## Control API of the fakes

`curl http://127.0.0.1:9100/__control/state` and the endpoints in [fakes/README.md](fakes/README.md):
`POST /__control/reset[?purge=1]`, `POST /__control/podcast/<id>/new-episode`, `POST /__control/lidarr/grab/<mbid>`,
`POST /__control/lidarr/complete/<mbid>`, and the Google ones (`fault`, `file`, `expire-tokens`, ...).

## Android emulator and phones

1. `npm run testbed:up` and note the server URL (`https://<LAN IP>:8443`).
2. Install the CA: `adb push testbed/.state/ca.crt /sdcard/Download/` then Settings > Security > Encryption &
   credentials > Install a certificate > CA certificate. On a phone, copy the file over and do the same.
3. A user-installed CA is trusted only by apps that opt in. The app's `network_security_config.xml` forbids
   cleartext and trusts system CAs only, so a debug build needs `<debug-overrides>` trusting user CAs (or the bed CA
   as a raw resource). See "Android" below.
4. The emulator reaches the host's LAN address directly, so use the same URL. `10.0.2.2` is not in the certificate and
   is not what presigned URLs are signed for.

## Troubleshooting

- `cannot reach the container engine`: `systemctl --user start podman.socket`, or set `DOCKER_HOST`.
- `could not detect a LAN address`: set `TESTBED_HOST` to an address the containers can reach (not `localhost`).
  After the LAN address changes (another network), run `npm run testbed -- reset`.
- A port is taken: unset ports move to the next free one at the first `up`; set `TESTBED_*_PORT` to choose.
- Rate limits (login, TOTP, Drive connect, podcast refresh) are per process. Repeated `test` runs on a running bed
  can hit them: add `--restart` to restart the SoundBucket container first (never the default, since other agents
  may share the bed). TOTP codes are tracked in `.state/totp-steps.json` so a code is never reused.
- `logs soundbucket`, `logs fakes`, `logs caddy`; `status` shows health.
- Everything for this bed is under compose project `sbtestbed`: `podman ps -a --filter label=com.docker.compose.project=sbtestbed`,
  `podman volume ls --filter label=com.docker.compose.project=sbtestbed`.

## Android (notes for the app side; nothing in apps/android is changed here)

- Debug network config: a `debug-overrides` block trusting user CAs (or a `res/raw/testbed_ca` trust anchor), so
  the emulator accepts the bed's certificate for both the API origin and the media endpoint. Release builds unchanged.
- A server URL setting (or a debug-only build config field) so instrumented tests can point at
  `https://<LAN IP>:8443`.
- A Gradle task (for example `connectedTestbedAndroidTest`) that reads `testbed/.state/settings.json` and
  `credentials.json` and passes the base URL and the seeded credentials as instrumentation arguments; it can call
  `node testbed/run.mjs up` first.
- Drive app flow: with `SB_ANDROID_CERT_SHA256` unset the callback returns to `soundbucket://drive/connected`; the fake
  consent page auto-approves, so the Custom Tab flow and `POST /api/drive/connections/:id/confirm` can be tested.
