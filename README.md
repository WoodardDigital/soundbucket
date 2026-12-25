# SoundBucket

A self-hosted audiobook, music, podcast and sermon server. Your media stays in an S3-compatible bucket, and the
installable web app (PWA) works on phones and desktops.

Licensed under AGPL-3.0-only. See [LICENSE](LICENSE).

## TL;DR

- **Audiobooks:** chapters, covers, progress that syncs across devices, bookmarks, and an import from Audiobookshelf (`soundbucket import-abs`).
- **Sermons:** a section of their own, with one list you can filter by preacher and series, the date preached, and played or unplayed progress like podcast episodes.
- **Music:** albums, artists, genres, songs, search, and private playlists you can reorder.
- **Podcasts:** RSS feeds, played from the publisher or from a copy kept in your bucket or in your own Google Drive, with follows and episode progress.
- **Share a clip:** pick a short part of a song, episode, audiobook or sermon and get a link. Anyone with the link can listen to that clip, with no account. Links last 30 days and can be revoked. A whole playlist can be shared the same way.
- **Offline on phones:** download books, sermons, music and podcast episodes to listen without a connection.
- **Google Drive libraries (optional):** users can attach their own Google Drive folder as a library. The files stay in their Drive. The admin can offer **Sign in with Google**: users sign in, click through their folders and pick one. Own-app and service-account connections are also supported.
- **Accounts:** invite links, two-factor sign-in (TOTP), library sharing, and an admin area.
- **Two looks:** a Modern theme and a Classic theme, each in light or dark.
- **Read-only option:** point it at a bucket it must never change.

## Quick start

You need Docker with Compose v2, and an S3-compatible bucket with an access key that can read and write it.

1. Clone the repository and copy the example settings.

   ```sh
   git clone https://github.com/WoodardDigital/soundbucket.git
   cd soundbucket
   cp .env.example .env
   ```

2. Edit `.env` and set these required variables. The full list is in [SETUP.md](docs/SETUP.md#configuration).

   ```sh
   SB_PUBLIC_URL=http://localhost:8080      # the address you open in a browser; https:// in production
   SB_SECRET_KEY=...                        # at least 32 characters: openssl rand -base64 48
   SB_S3_ENDPOINT=https://s3.example.com
   SB_S3_BUCKET=soundbucket-media
   SB_S3_ACCESS_KEY_ID=...
   SB_S3_SECRET_ACCESS_KEY=...
   ```

3. Create the data folder (it must be writable by uid 1000) and start the server.

   ```sh
   mkdir -p data
   docker compose up -d
   ```

4. Open http://localhost:8080. The setup page asks for a one-time token. Print one with:

   ```sh
   docker compose exec soundbucket node dist/index.js setup-token
   ```

   Paste the token, create the admin account, then create your first library.

Just trying it? `docker compose -f docker-compose.dev.yml up` runs SoundBucket with a local MinIO bucket and needs no S3 account (its setup token comes from the same command with `-f docker-compose.dev.yml`). Under rootless Podman, build the image first with `docker --context podman build --load -t soundbucket:dev .`. More on the dev stack and Podman: [SETUP.md](docs/SETUP.md#install).

## Using it

- **First run.** The setup page takes the token, creates the admin and your first library. See [First run](docs/SETUP.md#first-run).
- **Libraries.** Admins add libraries in the Admin tab. Books and music are scanned from their folders in the bucket on a schedule and at start-up (`SB_SCAN_CRON`, `SB_SCAN_ON_START`).
- **Inviting people.** Admins create invite links in the Admin tab, optionally with library access or admin rights. Links are valid for 72 hours by default. The invitee sets their own password from the link. There is no email.
- **Installing the app on a phone.** Open the server's address on the phone, then follow **Library → Install the app**: on iPhone it's Safari → Share → _Add to Home Screen_; on Android, the browser menu → _Install app_ (or the Install button on that page).
- **Downloading for offline.** Use the download button on a book, album, playlist or episode; **Library → Downloads** lists them and has the Wi-Fi-only switch. Android keeps downloading in the background. iPhone needs iOS 26 or later and the app open until the download finishes. See [Offline downloads on phones](docs/SETUP.md#offline-downloads-on-phones).
- **Sharing a clip.** Choose **Share a clip** in a song or episode menu, on a book or sermon page, or in the full-screen player. Set the start and end on the slider (by default up to 60 seconds of music or 5 minutes of speech; an admin can raise this to 10 minutes and 2 hours), then copy the link. The link plays only that clip, on a public page that needs no sign-in. **Library → My shares** lists your links and revokes them. **Share playlist** in a playlist's menu (or on Liked Songs) makes a link to the whole playlist as it is at that moment; each song plays up to the music cap. An admin can turn sharing off with `SB_SHARES_ENABLED=false`. See [Snippet sharing](docs/OPERATIONS.md#snippet-sharing).
- **Themes.** Pick a look in **Library → Account & security**. The **Modern theme** is the dark default, with bottom tabs. The **Classic theme** has a top app bar, a side menu, card grids and a full-width player bar, and comes in **Light**, **Dark** or **Match device** (the default, which follows your device). Your choice follows you across devices. Tablets and desktops get a wider layout; phones keep theirs. Only the look and navigation change: your libraries, playlists and progress are the same in both.
- **Admin tab** (server admins only). Users, invites, libraries and their grants, and storage allowances.
- **Uploads.** Admins, library admins and users with a _can upload_ grant can add audio in the app. Files go to the server in chunks and are filed into the library. Storage allowances start at zero, so an admin sets them. See [Uploads, quotas and user libraries](docs/SETUP.md#uploads-quotas-and-user-libraries).
- **Google Drive.** If the server admin has enabled Google Drive and allowed you, **Library → Google Drive** attaches a folder from your own Drive as a library. Your files stay in your Drive. See [Google Drive: help for users](docs/SETUP.md#google-drive-help-for-users).

## Documentation

| Document                                   | What's in it                                                                                                                                                                            |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [docs/SETUP.md](docs/SETUP.md)             | Setup and configuration: install options, the variables, first run, sign-in and 2FA, libraries, read-only mode, bucket CORS, backups and restore, CLI, endpoints, privacy notes         |
| [docs/OPERATIONS.md](docs/OPERATIONS.md)   | Running SoundBucket on a Docker host: the full configuration reference, backups and restore, upgrades, reverse proxies, health and metrics, troubleshooting, and each feature in detail |
| [docs/API.md](docs/API.md)                 | The HTTP API: authentication, errors, rate limits and every endpoint                                                                                                                    |
| [docs/CLI.md](docs/CLI.md)                 | The `soundbucket` command: each subcommand, its flags and exit codes                                                                                                                    |
| [docs/KUBERNETES.md](docs/KUBERNETES.md)   | Deploying as a single-replica Kubernetes workload                                                                                                                                       |
| [docs/THEMES-SPEC.md](docs/THEMES-SPEC.md) | Themes and responsive layout: the spec and what was built                                                                                                                               |
| [docs/DESIGN.md](docs/DESIGN.md)           | Design decisions, data model, backups, deployment rules and the phase plan                                                                                                              |
| [apps/web/README.md](apps/web/README.md)   | The PWA: development, tests, and the manual browser checklist                                                                                                                           |

## Development

Requirements: Node 24 or newer, and `ffmpeg` and `ffprobe` on your `PATH` (the container image includes them).

```sh
npm ci
cp .env.example .env       # then set the variables (see Quick start)
set -a; . ./.env; set +a   # export them for the non-container run
npm run dev                # tsx watch; or: npm run build && npm start
npm test                   # unit tests
npm run typecheck
npm run lint               # biome check .
npm run test:integration   # MinIO via testcontainers; needs a container runtime (see SETUP.md#rootless-podman-note)
```

Local test bed: `npm run testbed:test` builds this checkout, boots MinIO, a TLS front and fakes of every outside
service (Lidarr, MusicBrainz, Cover Art Archive, Audnexus, podcast directory and feeds, Google), seeds users and
media, and runs the API contract suite and a Playwright smoke against it. `npm run testbed:up` leaves it running for
manual use (phones and the Android emulator included). See [testbed/README.md](testbed/README.md).

Secret scanning: [gitleaks](https://github.com/gitleaks/gitleaks) 8.30.1 checks every commit. Turn the hooks on once per
clone with `git config core.hooksPath .githooks`: `pre-commit` refuses staged secrets, `post-commit` re-checks the new
commit and warns, `pre-push` refuses a push that carries one. CI (`Secret-Scan`) scans the full history on every push.
Rules and the few narrow allowlists (test placeholders, `REPLACE_ME` examples) are in `.gitleaks.toml`.

The web app is in `apps/web` ([apps/web/README.md](apps/web/README.md)). Shared API schemas are in `packages/api`.

## License

AGPL-3.0-only. See [LICENSE](LICENSE).
