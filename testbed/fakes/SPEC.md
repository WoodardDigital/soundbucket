# testbed/fakes — spec

One Node 24 HTTP server (no framework needed; plain `node:http`, TypeScript run via `tsx` or plain ESM JS — keep deps minimal) that impersonates every external service SoundBucket calls, for the local test bed. It runs as the compose service `fakes` on port **9100**. Build context is the repo root; Dockerfile is `testbed/fakes/Dockerfile` (node:24-bookworm-slim + `ffmpeg`).

The other half of the test bed (compose, MinIO, Caddy TLS front, seeder, contract suite, `run.mjs`) is owned by another session. Do not create or edit anything outside `testbed/fakes/` and the shared module noted below.

## Ground truth

Server code is in `apps/server/src`. Read these before writing each fake and match shapes exactly:

- Lidarr: `src/lidarr/client.ts`, `src/lidarr/service.ts` (webhook payload zod ~lines 88-104, `handleWebhook`), `src/http/routes/requests.ts` (webhook route ~176-225), `src/lidarr/poller.ts`. Existing in-process fake: `apps/server/test/fakes/lidarr.ts` — **reuse its logic**: extract the routing/state into a shared, framework-free module both can import (e.g. move the core into `testbed/fakes/src/lidarr-core.ts` and have `apps/server/test/fakes/lidarr.ts` keep its exact public API by wrapping it — or, if that's messy, port it and leave the test fake untouched. Server unit tests must still pass either way: `npm test -w @soundbucket/server`).
- MusicBrainz + CAA: `src/scan/musicbrainz.ts`, `src/scan/music-genres.ts` (`pickMbGenres` — check the genre field shape it needs).
- Audnexus: `src/scan/audnexus.ts`, and how the scanner reads the ASIN (`src/scan/scanner.ts` ~813, and the tag reader) — document the exact tag name in the README so the seeder can write it.
- iTunes search: `src/podcasts/discover.ts`.
- RSS feeds: `src/podcasts/feed.ts`, `src/podcasts/poller.ts`, `src/podcasts/safe-fetch.ts`.

## Routes (all on :9100)

- `GET /__health` → 200 `{ok:true}`.
- `/lidarr/api/v1/...` — Lidarr v1 as the server calls it (`SB_LIDARR_URL=http://fakes:9100/lidarr`). Require `x-api-key` == `FAKES_LIDARR_API_KEY` (401 otherwise). Endpoints: system/status, rootfolder (`[{id:1,path:"/music",accessible:true}]`), qualityprofile, metadataprofile, album/lookup (`term=` free text and `term=lidarr:<mbid>`), GET album?foreignAlbumId, POST album, PUT album/monitor, POST command (AlbumSearch), GET queue, GET history. Return `images: []` in lookups (the server only proxies CAA/archive.org covers anyway). Lookup catalogue = every album in catalog.json (both `seeded` and `requestable`); `seeded` albums are pre-held as fully imported (trackFileCount == totalTrackCount) so requesting one goes straight to `imported`.
- `/musicbrainz/ws/2/...` — release/<id>, release-group/<id>, artist/<id>, release?query=... (lucene `release:"T" AND artist:"A"`; return score 100 for exact normalized title+artist match from the catalog, else empty list). JSON only. 404 for unknown ids. Include genres on release-groups and artists.
- `/coverart/release/<id>/front-500` and `/coverart/release-group/<id>/front-500` — return a real JPEG (generate once at startup with ffmpeg, e.g. a solid colour or `testsrc` frame, 500x500; different colour per album is nice). 404 for unknown. Never redirect.
- `/audnexus/books/<asin>?region=` — Audnexus book JSON with the fields the server reads (summary/description, releaseDate, narrators[{name}], seriesPrimary{name,position}, language, subtitle) plus realistic extras (asin, title, authors, chapters are separate in real Audnexus — don't need). 404 for unknown.
- `/itunes/search?term=&media=podcast&entity=podcast&limit=&country=` — `{resultCount, results:[{collectionId, trackId, collectionName, trackName, artistName, feedUrl, trackCount, artworkUrl600}]}` matching catalog podcasts by case-insensitive substring of title/author. `feedUrl` = `${FAKES_PUBLIC_BASE}/feeds/<id>.xml` (default base `http://fakes:9100`).
- `/feeds/<id>.xml` — RSS 2.0 + itunes namespace, valid for `src/podcasts/feed.ts`: channel title, itunes:author, description, language, itunes:image href (`/feeds/<id>/cover.jpg`, real JPEG), items newest-first with guid, title, description, pubDate (RFC 822), itunes:duration, enclosure url=`${base}/media/<id>/<guid>.mp3` type audio/mpeg length=<bytes>. Support ETag + Last-Modified and answer 304 on match (the poller sends conditional headers). No DOCTYPE.
- `/media/<podcastId>/<guid>.mp3` — real MP3 (ffmpeg sine, duration from catalog, cache generated files under a temp dir). Must support `Range` (206 + Content-Range), `HEAD`, 416 for bad ranges, Accept-Ranges: bytes, Content-Length.
- `/google/*` — not now (phase 2). 404.

## Control API

- `POST /__control/reset` — restore all in-memory state to catalog defaults (Lidarr held set, queue, history, call log, podcast episode lists). Does **not** delete MinIO objects it created (say so in the response); optional `?purge=1` deletes objects under `FAKES_LIDARR_LIBRARY_PREFIX` that fakes itself uploaded.
- `GET /__control/state` — JSON: lidarr held albums (+ monitored, trackFileCount), queue, recent call log (last 200, method+path+status, no api keys), podcasts with episode counts, config summary (no secrets).
- `POST /__control/podcast/:id/new-episode` — body optional `{title?, seconds?}`; prepends a new episode (fresh guid, pubDate now), bumps ETag/Last-Modified. Returns the episode.
- `POST /__control/lidarr/grab/:albumMbid` — album must be held (requested). Adds a queue record (status "downloading", trackedDownloadState "downloading", size, sizeleft = size/2), a history `grabbed` record, and POSTs a `Grab` webhook to SoundBucket.
- `POST /__control/lidarr/complete/:albumMbid` — the import: generate one short MP3 per catalog track with ffmpeg, tagged (ID3v2.4) with title, artist, album_artist, album, track n/N, date/year, and `MUSICBRAINZ_RELEASEGROUPID` = album mbid, `MUSICBRAINZ_ALBUMID` = releaseMbid, `MUSICBRAINZ_ARTISTID` (check `src/scan/music-tags.ts` for exact tag names the scanner reads, e.g. TXXX "MusicBrainz Release Group Id" — match whatever it parses), plus embedded cover art. Upload to MinIO (S3 PutObject via `@aws-sdk/client-s3`, path-style, endpoint `FAKES_S3_ENDPOINT`) at `${FAKES_LIDARR_LIBRARY_PREFIX}<Artist>/<Album> (<year>)/<NN> - <Title>.mp3`. Then set held trackFileCount = total, clear the queue entry, and POST a `Download` webhook whose `trackFiles[].path` are `/music/<Artist>/<Album> (<year>)/<NN> - <Title>.mp3` (Lidarr root folder `/music`), `artist.path` `/music/<Artist>`, `albums:[{id, mbId, title}]`, `isUpgrade:false`. Returns `{uploaded:[keys], webhook:{status}}`. If the album isn't held, 409.
- Webhook: `POST ${FAKES_SB_URL}/api/hooks/lidarr`, Basic auth `lidarr:${FAKES_LIDARR_WEBHOOK_PASSWORD}`, JSON, shaped like real Lidarr v2 webhooks (eventType, instanceName "Lidarr", applicationUrl, artist{id,name,path,mbId}, albums[{id,mbId,title,releaseDate}], trackFiles[{id,path,quality,size}], downloadClient, downloadId). Check the server route for any header it requires (CSRF/origin exemption, content-type). If FAKES_SB_URL or the password is unset, skip the webhook and report `{skipped:true}`.
- Auto mode: if `FAKES_LIDARR_AUTO_COMPLETE_SECONDS` > 0, an `AlbumSearch` command (or POST album with searchForNewAlbum) schedules grab after 1s and complete after N seconds for that album. Default 0 (off). This lets agents exercise the full lifecycle with no control calls.

## Env

`FAKES_PORT` (9100), `FAKES_PUBLIC_BASE` (http://fakes:9100 — the base embedded in feed/enclosure/cover URLs), `FAKES_CATALOG` (default `testbed/fakes/catalog.json` resolved relative to the server file), `FAKES_S3_ENDPOINT`, `FAKES_S3_BUCKET`, `FAKES_S3_ACCESS_KEY_ID`, `FAKES_S3_SECRET_ACCESS_KEY`, `FAKES_S3_REGION` (us-east-1), `FAKES_LIDARR_LIBRARY_PREFIX` (e.g. `music/`), `FAKES_SB_URL` (http://soundbucket:8080), `FAKES_LIDARR_WEBHOOK_PASSWORD`, `FAKES_LIDARR_API_KEY` (default = the sentinel in test/fakes/lidarr.ts), `FAKES_LIDARR_AUTO_COMPLETE_SECONDS` (0), `FAKES_LOG` (info).

## catalog.json (schema agreed with the other session — may add fields, never rename)

```json
{
  "artists": [{ "mbid": "", "name": "", "sortName": "" }],
  "albums": [
    {
      "mbid": "<release-group mbid>",
      "releaseMbid": "",
      "title": "",
      "artistMbid": "",
      "year": 2001,
      "type": "Album",
      "genres": ["rock"],
      "tracks": [{ "title": "", "seconds": 8 }],
      "state": "seeded"
    }
  ],
  "audiobooks": [
    {
      "asin": "",
      "title": "",
      "author": "",
      "narrator": "",
      "seconds": 20,
      "summary": "",
      "series": { "name": "", "position": "1" },
      "chapters": [{ "title": "", "startMs": 0 }]
    }
  ],
  "podcasts": [
    {
      "id": "slug",
      "title": "",
      "author": "",
      "itunesId": 1000001,
      "description": "",
      "episodes": [{ "guid": "", "title": "", "pubDate": "2026-10-01T09:00:00Z", "seconds": 10 }]
    }
  ]
}
```

Content: invent obviously-fictional artists/titles (no real bands/books/podcasts). Use valid v4-format UUIDs that look fake-but-valid. Provide: 3 artists; 3 `seeded` albums (3–5 tracks each, 5–15 s per track) and 4 `requestable` albums (at least one EP, one with a title that needs URL-encoding, e.g. an ampersand/apostrophe); 2 audiobooks; 3 podcasts (3–6 episodes each, 8–20 s). Keep everything short so generation is fast.

## Deliverables

- `testbed/fakes/Dockerfile`, `testbed/fakes/package.json` (own deps: `@aws-sdk/client-s3`, maybe `tsx`; or reuse the root workspace — prefer making it a standalone package that `npm ci` installs alone; check how the root `package.json` workspaces are declared and don't break `npm ci` at the root), `testbed/fakes/src/*`, `testbed/fakes/catalog.json`, `testbed/fakes/README.md` (every route, control endpoint, env var, the exact tags the seeder must write, and curl examples).
- Unit tests for the fakes (node:test or vitest), runnable with one command, covering: each route's shape, Range on media, 304 on feeds, control reset/new-episode, and complete() against a real MinIO (testcontainers or a `podman run` MinIO — rootless Podman: `DOCKER_HOST=unix://$XDG_RUNTIME_DIR/podman/podman.sock`), plus a check that the webhook payload parses with the server's own zod schema (import it from apps/server/src if exported; otherwise mirror and note it).
- It must actually run: `podman build -f testbed/fakes/Dockerfile -t sb-fakes .` then `podman run -p 9100:9100 sb-fakes` and curl every route.

## Rules

- Rootless Podman only (`docker --context podman` or `DOCKER_HOST` above). Never touch the real bucket, the test instance on :8099, `~/.local/share/soundbucket-test`, or any cluster.
- Use container names/ports that can't collide: prefix test containers `sbfakes-test-`, use random host ports for tests.
- Don't commit; leave changes in the worktree.
