# SoundBucket for Android

A native Android client for SoundBucket (Kotlin, Jetpack Compose, Media3, Room, WorkManager).
**This is phase A6** (Android Auto, widget, App Links, release; A5: Library, account, admin) (A4: music and podcast writes; A5: Library, account, admin, uploads, Drive, requests; A3, on top of A0: build, design system, sign-in, enrolment, invites; and A1: the offline-first
data layer and the read-only browse screens). A2 adds the player: one Media3 `MediaLibraryService` for books, music and
podcasts, a mini player and full players, a stream cache, chapters, bookmarks, speed, sleep timer, a music queue with
radio and autoplay, and progress and play reporting through the outbox. A3 adds downloads (a worker per file with resume), offline mode, a Downloads screen and auto-download rules. A4 adds the music and podcast writes (likes, playlists, smart playlists, radio and autoplay settings, podcast add/follow/manage/pin). Account/admin (A5) is separate; the Library root, account and admin are placeholders (Library links to Downloads).

The Gradle project has no `package.json`, so npm workspaces, Biome and the server Dockerfile ignore it.

## Build

You need JDK 21 and the Android SDK. Gradle 9 does not run on the system JDK 27, so use the pinned one:

```sh
cd apps/android
mise install                         # installs Temurin 21 from mise.toml
export JAVA_HOME=$(mise where java)  # or: eval "$(mise env)" (any JDK 21 works)
echo "sdk.dir=$HOME/Android/Sdk" > local.properties   # git-ignored
./gradlew assembleDebug              # app/build/outputs/apk/debug/app-debug.apk
```

The SDK needs platform `android-36` and build-tools 36. The wrapper downloads Gradle 9.9.2 on first run.

| Command | What it does |
| --- | --- |
| `./gradlew assembleDebug assembleRelease testDebugUnitTest lint` | The check CI runs on every pull request (the release build is unsigned and minified, to catch missing R8 keep rules; screenshots are not verified in CI) |
| `./gradlew recordRoborazziDebug` | Re-record screenshots (`app/src/test/screenshots`) after an intended UI change |
| `./gradlew testDebugUnitTest` | Unit tests only (plain JVM, MockWebServer, no emulator) |
| `./gradlew :core:network:testDebugUnitTest` | One module |
| `./gradlew assembleRelease` | R8-minified release APK. Unsigned unless the `SB_KEYSTORE_*` variables are set |
| `./gradlew installDebug` | Install on a connected device |

## Run

Install the debug APK on a phone or emulator. The first screen asks for the server address (prefilled
from `SB_DEFAULT_SERVER_URL` at build time, empty otherwise) and checks `GET /api/version` before going on.

- **Debug builds allow plain `http://`** so you can reach the dev stack (`docker-compose.dev.yml`). From the Android
  emulator the host machine is `http://10.0.2.2:<port>`. Release builds are HTTPS only
  (`app/src/main/res/xml/network_security_config.xml`, replaced in `app/src/debug/`).
- The app signs in as a device (`client: "device"`, name `"<Build.MODEL> (Android)"`) and keeps the bearer token
  encrypted with an Android Keystore key.
- Invite links open the app: `soundbucket://invite/<code>[?server=<origin>]`, and
  `https://<default server>/invite/<code>`. You can also paste a code or link on the invite screen.

## Where things live

```
apps/android/
  settings.gradle.kts, build.gradle.kts, gradle/libs.versions.toml   version catalog: every version is here
  app/                    Application, MainActivity, nav/, shell/ (bottom bar, rail), screens + view models: auth/, home/, books/, sermons/, music/, podcasts/, search/, player/ (mini + full players, sheets); Hilt wiring (di/)
  core/model/             Wire types (kotlinx.serialization), written by hand from packages/api
  core/network/           OkHttp + Retrofit, auth interceptor, error mapping, Keystore token store, device id, server URL
  core/data/              Offline-first repositories (Room Flow out, TTL refresh), sync engine, outbox writer, SyncWorker
  core/designsystem/      Themes (Modern, Classic light/dark/system), tokens, typography, shared components
  core/database/          Room (schemas in core/database/schemas): entities, DAOs, outbox, sync_state
  core/player/            Media3 service (PlaybackService), PlaybackEngine, data sources + stream cache, StreamResolver, BookTimeline, SleepTimer, trackers, radio, MediaController client
  core/upload/            Upload engine (sized part PUTs, resume), foreground worker (dataSync), manifests, progress tracker
  core/download/          Download engine (a CoroutineWorker per file), manager, auto-download rules, DownloadedFiles lookup
  widget/                 Glance home-screen widget (4x1, 4x2), pushed to by the player service
```

Key files:

- `core/network/Interceptors.kt`: the bearer token goes only to the configured server's host (never to a presigned
  bucket URL). 401 on an authenticated call clears the token and signals sign-out; 403 `mfa_setup_required` signals
  enrolment. `ErrorMappingInterceptor` turns every failure into an `ApiException` with the server's error `code`.
- `core/network/ErrorMessages.kt`: user-facing sentences, the same wording as `apps/web/src/lib/api/messages.ts`.
- `core/designsystem/Tokens.kt`: colour tokens copied from `apps/web/src/app.css`. Keep the two in step.
- `app/.../nav/AppRoot.kt`: the navigation graph and the 401/403 handling.

## Tests

Unit tests run on the JVM with MockWebServer. The token store tests use a software AES key because a plain JVM has no
Android Keystore; the Keystore-backed cipher is exercised on a device.

- `core/network`: auth interceptor, error mapping, token storage, device id, server URL normalisation
- `core/data`: invite link parsing
- `core/designsystem`: theme resolution and token spot checks
- `app`: `LoginViewModel` and `AuthRepository` against MockWebServer
- `core/player` (81 tests, Robolectric + MockWebServer + Media3 test utils, tiny MP3 fixtures in `src/test/resources`): URI
  resolution and expiry refresh, bearer-origin scoping, cache replay, a real ExoPlayer through the data source chain (403
  refresh, unavailable skipping, book as one timeline, radio and autoplay triggers), sleep timer, progress cadence, play
  threshold, resume rules, recovery and battery policy
- `app/player`: mini and full player wiring tests

## Android Auto, widget, links, About (A6)

- **Android Auto**: `core/player/auto/` builds the browse tree from Room only (works offline): four root tabs.
  - *Continue listening* (a Downloads folder first, then books, episodes and sermons in progress).
  - *Books*: Recent, Series and, only when the user has sermons, Sermons (recent sermons, and By preacher with one folder per preacher).
  - *Music*: Liked songs (first row "Shuffle all liked"), Playlists, Recent albums, Albums (every cached album, A to Z), Artists (artist, then
    their albums) and Radio from the current track.
  - *Podcasts*: New episodes and Shows.

  Search is `onSearch`/`onGetSearchResult` over cached data (books, series, albums, songs, artists, shows, sermons, playlists).
  **Voice** ("play X") ranks every cached match by how well its name fits and plays the best one; when the assistant says it is music
  (`EXTRA_MEDIA_FOCUS`, `_ARTIST`, `_ALBUM`, `_TITLE`, `_PLAYLIST`, `_GENRE`) music outranks books. "Play <show>" plays the show's newest
  unplayed episode (else the newest), "play <series>" the first unfinished book of the series, "play <artist>" that artist's cached songs
  shuffled. An empty request ("play SoundBucket") starts Continue listening, else the saved session, else Liked songs shuffled, else the
  newest album, and only answers with an error when nothing is cached.
  **Car buttons** are custom session commands (Android Auto drops player-command buttons): back and forward by the skip intervals plus
  playback speed (0.75 to 2 in steps of 0.25, the ones the car has a matching icon for) for books, episodes and sermons; like or unlike, shuffle and repeat for music. They are rebuilt when
  the kind, like state, shuffle, repeat or speed changes. The notification and lock screen keep their own buttons.
  **Signed out**, a trusted caller (Auto, the assistant) is told "Sign in to SoundBucket on your phone" (an authentication error on browse and
  search, shown by Auto as the playback error with an Open SoundBucket action); signing in clears it and tells the car to reload the tree. The
  tree also reloads after a sync and, at most every few minutes, after the lists it reads are refreshed (each list has its own cache lifetime).
  A start that fails (nothing downloaded and no connection, nothing cached) is sent to the head unit as a readable message.
  Artwork, for the browse tree and for the now-playing item and queue, is a `content://<package>.covers/cover/<id>?s=thumb|full&v=<hash>` URI
  served by `CoverProvider` (exported, read-only, one URI shape, covers fetched through Coil's cache); the app's own image loading reads the
  same URIs. Declared: `automotive_app_desc`, the media service intent filters. Test with the Desktop Head Unit.
- **Using it in a car**: a build that did not come from Google Play only shows up in Android Auto after turning on *Unknown sources* in Android
  Auto's developer settings: open Android Auto settings, tap *Version* ten times, open the three-dot menu, choose *Developer settings* and enable
  *Unknown sources*. Then connect to the car (or the Desktop Head Unit), pick SoundBucket in the media apps, and sign in on the phone first.
- **Cover prefetch**: when a download group completes, its thumb and full covers (and every track's album) go into Coil's disk cache.
- **Widget** (`widget/`): Glance 4x1 and 4x2, no `updatePeriodMillis`. The player service pushes a `WidgetState` on play/pause, item change,
  seek and metadata change (never on a timer); idle shows Continue listening from Room; the buttons send media keys to the service.
- **App Links** (host = the build's `SB_DEFAULT_SERVER_URL`): `https://<host>/invite/*`, `/reset/*` and `/app/drive/connected` (autoVerify), plus `soundbucket://invite/<code>[?server=]`
  and `soundbucket://reset/<token>[?server=]`. A reset link opens "Set your password" (`POST /api/password-resets/:token`).
- **About** (Account): app version, `GET /api/version`, and a banner when the server's major.minor is newer than `MAX_TESTED_SERVER_VERSION`
  (`app/.../account/About.kt`; bump it when you test against a newer server).

## Release

CI (`.github/workflows/android.yml`) builds (debug and minified release), tests and lints pull requests that touch `apps/android/`. Pushing a tag
`android-v1.2.3` builds a signed APK (`soundbucket-1.2.3.apk`, `versionCode` 10203) and attaches it to the GitHub
release. It needs four repository secrets: `ANDROID_KEYSTORE_BASE64` (`base64 -w0 release.jks`),
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. To sign locally, export `SB_KEYSTORE_FILE`,
`SB_KEYSTORE_PASSWORD`, `SB_KEY_ALIAS` and `SB_KEY_PASSWORD` and run `./gradlew assembleRelease`. Pass
`-PversionName=1.2.3 -PversionCode=10203` to set the version.

## Screenshot tests

Roborazzi + Robolectric render every A1 screen and the A2 players (mini player, book, music and episode players, sheets)
from fake state in Modern (dark), Classic light and dark, in loading, empty, offline, error and content states, plus
tablet width for the main lists. 216 PNGs are committed in `app/src/test/screenshots`; `./gradlew verifyRoborazziDebug` compares
them (tolerance 0.5%); CI does not run it, so run it locally after UI changes. No emulator is needed.

## Player (A2)

- `PlaybackService` (`core/player`) owns one ExoPlayer and a MediaSession. The app talks to it through a `MediaController`
  (`MediaControllerPlayerClient`, behind the `PlayerClient` interface that screens use through `LocalPlayerUi`).
- Media items are `sb://track/<id>`, `sb://book/<itemId>` (all files, one timeline) and `sb://episode/<id>`. The data
  source turns them into a downloaded file (`LocalMediaLookup`, empty until A3) or a fresh presigned URL, behind an LRU
  stream cache (1 GiB by default) keyed on the `sb://` URI. The bearer token goes to the server's origin only.
- Lost connection: a network error with no server answer does not skip music or stop a book. While the phone says it is
  offline it waits at once; while it still says "validated" (a dead zone keeps that for a while) the quick retries (1, 2,
  4 s) run first, then it waits too. The player shows "Waiting for connection…" and carries on when the network is back (up
  to 10 minutes per outage, then a Retry error). Server answers (HTTP status, unavailable tracks) keep the retry-then-skip
  rules. Pausing during an outage stops the 30 s probe, and the idle timer still ends the service. Downloads and fully
  cached streams play without a network; a download whose file has gone (SD card removed) streams instead.
- Battery: offload with the screen off at 1x (gapless required for music only), `WAKE_MODE_LOCAL` for downloads and
  `WAKE_MODE_NETWORK` only while streaming, a 2 to 4 minute read-ahead, no timers while paused except the 10 minute
  service stop.
- Settings are device-local in `PlayerSettings` (skip intervals, cache size, speed, shuffle and repeat). There is no screen for
  them yet (A5).

## Known gaps in A2

- Not run on a device: notification layout and button slots, audio focus and Bluetooth, offload and gapless on real hardware,
  the Android 13 notification prompt, foreground-service start rules. No battery audit (A6).
- `GET /api/me` does not send `playMinSeconds` yet (S3); the player reads it when present and assumes 30 s otherwise.
- Library/account/admin are placeholders (A5). Android Auto's browse tree and the widget come in A6.

## Downloads (A3)

- Whole files under `filesDir/media` (or the app's external folder, a setting), one `CoroutineWorker` per file, `Range` + `If-Range`
  resume, 2 at a time, Wi-Fi only by default, storage-not-low. A download you start is expedited and foreground (`dataSync`) with one
  grouped notification. 429 `Retry-After`, 409 `stale_item` (stale), 403 `download_forbidden` and 404 (gone) are handled; a video
  episode asks the server for audio first (`POST /api/episodes/:id/audio`) and backs off instead of looping while it prepares.
- You can download books, albums, playlists (smart ones frozen at that moment), Liked songs and episodes where the account may
  (`canDownload`). Controls are on book detail, album, playlist, Liked and episode rows; the **Downloads** screen (Library tab) shows
  groups, sizes, progress, retry, remove, update, storage used/limit, Wi-Fi only, charging, storage limit, remove-finished and the rules.
- Downloaded media plays from disk with `streamed: false`; offline, Books shows downloads (and a Downloaded chip), Music shows downloaded
  albums, songs and a virtual "Downloaded" playlist, a show lists its downloaded episodes, and the outbox flushes when you are back online.
- Auto-download rules (podcast: newest N unplayed and delete played after X days; Liked songs; a playlist) run in one periodic job
  (12 h, flex 4 h, unmetered, battery not low, charging by setting) and when the app opens on Wi-Fi. They never pass the storage cap and
  never fetch what you removed by hand.
- Tests: `core:download` (MockWebServer resume/If-Range/429/409/403, engine, manager, rules, WorkManager test driver), DAO and
  migration tests, the player's local lookup, and Downloads view model, UI and screenshot tests.


## Library, account, admin, uploads, Drive, requests (A5)

- **Library tab**: role pill, Downloads, Playlists, My requests and the approver queue (only when `GET /api/requests/config` says so),
  Google Drive, Upload (on, or off with the reason for admins), Account, the storage summary and Sign out. Every row follows the
  server's feature flags: unmounted routes (404) hide the row.
- **Account & security** (`account/`): theme and appearance, default views, autoplay, change password, two-factor (set up with QR,
  turn off, regenerate recovery codes), libraries and storage, sessions (this device marked, others revocable). Each preference saves
  at once with `PATCH /api/me/preferences`; writes need a connection.
- **Step-up** (`core/data/StepUp.kt`, `common/StepUpDialog.kt`): admin actions that could take over an account (reset password, reset
  two-factor, add an admin, promote to admin, invite with `makeAdmin`) first run without proof. On 403 `step_up_required` the app asks for
  the listed `factors` (password, plus an authenticator code when the admin has two-factor on) and repeats the call with `currentPassword`
  and `totpCode`; 403 `step_up_failed` keeps the dialog open with "Wrong password or code"; Cancel changes nothing. `StepUpGate.run { proof -> ... }`
  wraps a call; `StepUpProof` is a sealed type (password, or a passkey assertion) and its `toString` never prints the secret.
  The admin's own row has no password or two-factor reset (the server answers 403 `self_target_refused`). Regenerating recovery codes also
  sends the authenticator `code`. Delete-files-too sends `{"confirmName": <library name>}` to the purge route. The audit filter knows
  `stepup.ok` and `stepup.fail`. A 429 says "Too many attempts. Try again in N minutes." from `Retry-After`.
- **Passkeys** (Android 14+ only; `core/data/PasskeyRepository.kt`, `PasskeyAuthenticator.kt`, `auth/CredentialManagerPasskeys.kt`,
  `account/PasskeysSection.kt`): sign in, add, rename, remove, and confirm sensitive actions with a passkey. It uses the platform
  Credential Manager through `androidx.credentials:credentials` only, no Play services library, so it works on a sideloaded APK with
  any provider the person has turned on (their screen lock through Google Password Manager, 1Password, Bitwarden...). Before Android 14,
  on servers older than passkeys and on servers where they are off, nothing about passkeys is shown (Account still lists old rows for
  removal when the server has them off). The app passes the server's `publicKey` options to Credential Manager unchanged and posts the
  answer back; every attempt fetches fresh options (ceremonies are single use, 5 minutes).
  - **Login**: "Sign in with a passkey" when `GET /api/version` says `passkeys.available`. It sends `client: "device"` and the device
    name and stores the token like a password sign-in (restricted sessions go to enrolment). The two public passkey calls carry the
    `X-SB-Public-Call` marker, so `AuthInterceptor` sends no token and a 401 from them never signs out an existing session.
  - **Account**: a Passkeys section (list with "Synced" / "This device only", rows made for another host shown as unusable with Remove
    only, rename, remove with confirmation, the limit of 10, "Add a passkey" behind a step-up, then a rename prompt). The password,
    two-factor setup, two-factor off and recovery-code dialogs offer "Use a passkey instead" when the person has one that works here.
  - **Step-up**: when the server lists the `passkey` factor, `StepUpDialog` shows "Use a passkey instead"; `StepUpGate` fetches
    `POST /api/me/passkeys/step-up`, shows the phone's sheet and retries the action with `{passkey: {ceremony, response}}`. 403
    `invalid_passkey` keeps the dialog open.
  - **Invite and first-run setup**: after the account is made (and the session is not restricted to two-factor setup, on Android
    14+ with passkeys on at the server) one skippable screen, "Sign in faster next time", offers "Add a passkey" with the password
    just typed as the step-up proof (`auth/PasskeyOffer.kt`). The password is held only until the offer ends.
  - **Admin**: user detail shows "Passkeys: n", the list on demand, Remove on each and "Remove all passkeys" (confirmed). The reset-link
    dialog says resets do not remove their passkeys.
  - **The server must know this app**: it accepts the app's `android:apk-key-hash:...` origin only for fingerprints in
    `SB_ANDROID_CERT_SHA256`, and providers check `https://<host>/.well-known/assetlinks.json` (Google Password Manager checks from
    Google's servers, so the file must be reachable from the internet). After a refusal the app reads that file and, when it does not
    list this app's signing certificate, says the admin must add the fingerprint. A debug build has its own (debug keystore) fingerprint.
- **Admin tab** (`admin/`, server admins only): Users (detail, limits, requests mode, library access, reset password link, revoke
  sessions, reset two-factor, disable), Invites, Libraries (create, rename, rescan, access, delete with the remove/purge flow and its
  progress, uploads in progress), Bandwidth, Requests (Lidarr card and the approver queue) and Audit (action and person filters).
- **Uploads** (`upload/`, `core/upload`): pick files with the system document picker, checks as the web, a session per upload,
  `PUT .../parts/:n` with an exact `Content-Length` from a foreground WorkManager worker, resume from `GET /api/uploads/:id`.
- **Drive** (`drive/`): status, connections, connect (service-account key, own Google app, quick connect), folder check, library
  creation, rescans, sharing, disconnect. OAuth modes open a Custom Tab and return through `soundbucket://drive/connected`.
- **Album requests** (`requests/`): My requests, search and request, and the approver queue.
- **Sermons** (`sermons/`, shown when the account can reach a sermons library): a Sermons tab with the list, preacher and series
  chips, search and a status filter, and a `SermonDetail` screen (played or unplayed, resume, download). It has its own model,
  repository and Room tables (`SermonDao`), separate from Books, and uses `/api/sermons`. Home, shortcut tiles, search, Downloads
  and Auto open a sermon as a sermon. Books never lists sermons. A library's type is chosen when it is created (Admin, Drive
  setup, upload "New library") and shown read-only afterwards. Versions: 0.4.0 added Sermons; 0.4.1 fixed the type at creation.
  Server contract: `docs/SERMONS.md`.

Tests: `app/src/test/.../a5` (view models over a MockWebServer, logic, deep-link parsing, screenshot tests; passkeys in `PasskeyTests.kt` with a fake `PasskeyAuthenticator`, `PasskeyScreenshotTest.kt`) and `core:upload`
(MockWebServer: part sizes, no chunked bodies, resume, retries).

## Music and podcast writes (A4)

- **Outbox**: likes, playlist edits, follows, pins and the autoplay preference are `WriteOp`s (`core/data/WriteOps.kt`), applied to
  Room first and replayed oldest first by `RoomOpFlusher` (a transient failure stops the run so nothing overtakes it; a 4xx drops
  the op and the other waiting edits of that playlist, puts the state back from the server and says why through `WriteEvents`).
  A playlist made offline has a `local-...` id that is swapped for the real one when its create is sent. Playlist lists are not
  pulled over unsent edits, and `GET /api/likes/ids` is reconciled with unsent likes.
- **Needs the server** (`LibraryOnline`): the smart-rules preview, freeze, reshuffle, cover album search, discover, add/change/remove
  a podcast, refresh, clear saved copies. Screens reach everything through `LocalLibraryUi` (`music/LibraryUi.kt`).
- **UI**: hearts and a More menu on every song row, add to playlist (song, album, queue), playlist menu (rename, cover, delete, smart
  rules, reshuffle, save as playlist), drag-to-reorder, Start radio (track, album, artist, genre, Liked), autoplay switch in the
  player's More menu, Add podcast, show menu, mode sheet and episode pin, gated by `PodcastGating`.
- **Artwork fix**: the session uses `CoilBitmapLoader`, so notification and lock-screen covers go through the app's Coil/OkHttp stack.

## Share a clip (0.5.0)

- **What it does**: "Share a clip" makes a public link to a short part of a song, podcast episode, audiobook or sermon. The server
  cuts the clip; the app only picks the range. Server contract: "Sharing" in `docs/API.md`.
- **Where it is** (`shares/`): the song More menu, episode rows, the book and sermon detail screens and both full players
  (`ShareEntry.kt`). Every entry is hidden when the server has sharing off or the item has no known length.
- **The sheet** (`ShareSheet.kt`, `ShareRangePicker.kt`, `ShareViewModel.kt`): a two-handle range slider with nudge buttons, limits
  from `GET /api/shares` (`ShareRange.kt`; the slider's window is 10 minutes, or the server's cap when that is longer), and a preview that plays the chosen range on its own player (`core/player/SnippetPreview.kt`)
  without touching the queue. Create link calls `POST /api/shares` and polls `GET /api/shares/:id` while the clip is `preparing`,
  then offers Copy and the system share chooser (`ShareIntents.kt`).
- **Lists** (`ShareLists.kt`, `MySharesViewModel.kt`): Account → My shares (copy, revoke) and a Shares section in Admin. A row shows the kind (Song, Episode, Audiobook, Sermon, Playlist; a kind this app does not know reads "Link"), and a playlist link shows "N songs" where a clip shows its time range.
- **Share a playlist**: a whole playlist (manual or smart) or Liked Songs becomes one public link to a snapshot of its songs, each
  playing up to the server's music cap. "Share playlist" is in the playlist page's menu (`music/PlaylistScreen.kt`) and the Liked Songs
  menu (`music/LikedScreen.kt`, through `PinToHomeMoreButton(extra = ...)`), shown only when sharing is on and `limits.maxPlaylistTracks`
  is above 0 (an older server omits it, so it reads as 0 and the action stays hidden). The sheet is a confirmation, not a picker: the
  real song count, the lifetime in days and, when a song may be cut, "Each song plays for up to N seconds" (shown when the screen knows
  a song is longer than the music cap, or does not know the lengths, as on a Liked Songs list still paging in, and the cap is under
  10 minutes). Create link posts `{"kind":"playlist","id":"<playlist id or liked>"}` with no range keys (`CreateShareRequest.startMs` and
  `endMs` are null and left out by the app's `explicitNulls = false`); the link is `ready` at once, so there is no polling. New errors
  have their own words in `ShareText.error`: `playlist_too_long` (with `maxTracks`), `empty_playlist`, `playlist_sharing_disabled`.
  Models: `ShareOut.trackCount`, `ShareLimits.maxPlaylistTracks`. Tests: `SharePlaylistViewModelTest` (MockWebServer, exact body),
  `SharePlaylistUiTest`, `PlaylistShareMenuTest`, `ShareModelTest`.
- **Needs the server**: creating, listing and revoking are online only; nothing goes through the outbox.
- `/s/...` links are not app links: they open in the browser, so a friend without the app hears the clip.

## Libraries shown

- **What it does**: Account has a "Libraries shown" section with a switch for each library the account can reach. Turning one off
  hides it from this account's own views (its tab, Home, search, lists, playback) on every device. It only affects this account: access,
  grants and what other members see do not change. The motivating case is an admin who does not want the Sermons tab.
- **How**: `account/AccountViewModel.setLibraryShown` sends the whole `hiddenLibraries` list in `PATCH /api/me/preferences` (a whole-list
  replace), then `AccountRepository` refreshes `me`. The server's `libraries` is already without the hidden ones, so the tabs
  (`ShellViewModel` follows the cached `me`), Home and the lists drop them with no further change; `hiddenLibraries` (the reachable
  ones that are hidden) feeds the switches. A failed save leaves the switch where the server last had it, with the error shown.
- **Management is not affected**: upload targets, Drive and the Library role use `MeSnapshot.reachableLibraries` (shown plus hidden).
- **Downloads and cached rows**: a hidden library leaves `me.libraries` exactly as a lost grant does. Nothing is deleted: downloaded files
  and cached rows stay on the phone, only the section that listed them is gone, and anything that must ask the server by id gets a 404.
  (Android and web older than this feature need no update: they read the shorter `libraries` list.)

## NFC play tags

- **What it does**: an NFC sticker or card that opens SoundBucket and plays one thing, with the options you chose (one song on repeat,
  an album shuffled, and so on). Needs a phone with NFC; the action is hidden on a phone without it.
- **Write a tag** (`nfc/`): choose "Write to NFC tag" in a song's menu, the album, playlist or Liked Songs menu, the audiobook, sermon
  and episode screens, or the full music player's More menu. A song has "Repeat this song"; an album or playlist has Repeat (Off, All,
  One) and Shuffle; books, sermons and episodes have no options (they resume where you left off). Then hold a blank tag to the back of
  the phone. It works without the server. A locked tag, one that is too small (the message says how many bytes it needs) or one that
  moved too soon gets its own message; if NFC is off, the sheet has a button for the system NFC settings.
- **What a tag holds**: the link `soundbucket://play/<kind>/<id>[?repeat=all|one][&shuffle]` (kinds `track`, `album`, `playlist`,
  `book`, `sermon`, `episode`; Liked Songs is playlist `liked`) plus an Android application record for this app's package. Only an id: no
  server name, no account. The longest message is 136 bytes, so it fits an NTAG213 (`NdefSizeTest`). `shuffle=1` and `shuffle=0` are
  read too. Parsing and building: `nfc/PlayLink.kt`.
- **Tap a tag** (`MainActivity`, `nfc/NfcPlayViewModel.kt`): the phone must be unlocked and the app signed in (a session still at two-factor
  set-up counts as not signed in). Play links are accepted only from an `NDEF_DISCOVERED` intent, never from web links or other
  `VIEW` links, so a web page cannot start playback; another installed app can send that intent, but all it can do is what a tag can:
  play something from the signed-in library. Coming back from recents does not replay a tap, and the same link twice within 2 seconds
  plays once. The item is found through the usual repositories (saved copies serve offline) and played; what it can't do is said in a
  short message ("Sign in to SoundBucket to use this tag", "This tag's item isn't in your library", a connection problem, an empty
  album or playlist). A tag's repeat and shuffle are saved as the music modes, as if set from the player. A song is looked up in the
  saved copy only (the server has no single-song route), so a tag for a song the phone has never shown says it isn't in the library.
  While the write sheet is open the app holds NFC reader mode, so the tag is not handed to the system; after a failed write, choose
  Try again before holding a tag again. The player service ignores a saved-session restore that is overtaken by something started
  meanwhile (`PlaybackEngine.restoreLast`).

- **Songs on any phone**: a song tag asks the server for the song (`GET /api/tracks/:id`) and saves it with the rows the lists use, so it
  plays on a phone that never showed it. A server without that route answers 404; the saved copy then serves, and only without one is
  the song "not in your library".
- **Playlist tags for other accounts**: the write sheet for a playlist has "Other accounts can use this tag". It is a setting of the playlist,
  not of one tag (`PUT`/`DELETE /api/playlists/:id/tag-play`, owner only; turning it off stops every tag for that playlist working for
  other accounts). The switch starts as the server has it: on for a playlist that was never switched, and off for one the owner turned
  off (writing a tag does not turn it back on). When a tag has been written and the switch is on but the server does not have it yet, the app
  turns it on then (a tag that failed to write changes nothing). Changes are sent one at a time; a change that fails puts the switch back
  and shows a note, and if the setting can't be set (offline, an older server) the tag is still written and works for your account only.
  When a tag is tapped, the member's own playlist plays as before; if that is not found, the phone asks `GET /api/playlists/:id/tag-play`
  and plays the songs that member can see, with the tag's repeat and shuffle. That queue has no playlist context (no play history entry,
  no "go to playlist"), because the server only takes a playlist as a play context from its owner. Liked Songs has no such switch: a Liked
  Songs tag plays the tapper's own.

## RELEASING

1. **Keystore (once)**: `keytool -genkeypair -v -keystore release.jks -alias soundbucket -keyalg RSA -keysize 4096 -validity 36500`.
   Android only updates an app signed with the same key, so store `release.jks`, both passwords and the alias in a password manager (with
   the file attached) and never commit it.
2. **Secrets**: in the repository's Actions secrets set `ANDROID_KEYSTORE_BASE64` (`base64 -w0 release.jks`), `ANDROID_KEYSTORE_PASSWORD`,
   `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. The release job fails with "ANDROID_KEYSTORE_BASE64 is not set" if the keystore secret is
   missing; it never publishes an unsigned APK. (Local `./gradlew :app:assembleRelease` without the `SB_KEYSTORE_*` variables builds an unsigned APK, fine for checking R8.)
3. **Tag**: `git tag android-v1.2.3 && git push origin android-v1.2.3`. CI sets versionName 1.2.3 and versionCode 10203, tests, builds with R8,
   signs, verifies with `apksigner` and attaches `soundbucket-1.2.3.apk` to the GitHub release (`-rc1` style suffixes make a pre-release).
4. **Obtainium**: add the app with the repository URL (`https://github.com/<owner>/<repo>`), source GitHub, and under filters keep the release
   tag matching `android-v` (the release also holds server tags if you cut them from the same repo). Obtainium then installs and updates the signed APK.
5. **App Links**: run the server with `SB_ANDROID_CERT_SHA256` set to the release key's SHA-256 (`keytool -list -v -keystore release.jks -alias soundbucket`,
   the "SHA256" line, colon separated). The server (change S6, not built yet) serves it in `/.well-known/assetlinks.json`, which Android reads to verify `autoVerify` links
   (check with `adb shell pm get-app-links com.woodarddigital.soundbucket`).
