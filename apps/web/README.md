# SoundBucket PWA (`apps/web`)

SvelteKit 3 static SPA (Svelte 5, TypeScript strict, plain CSS), built with `adapter-static` into
`build/` and served by the server from `SB_WEB_DIR` (the Docker image copies it to `/app/web`).

```
npm run dev -w apps/web        # Vite dev server, proxies /api to http://localhost:8080
npm run build -w apps/web      # static build in apps/web/build
npm test -w apps/web           # vitest (logic + component tests, jsdom, fake-indexeddb, OPFS fake)
npm run test:e2e -w apps/web   # Playwright smoke test (see e2e/README below)
```

Layout: `src/lib/api` (typed client on `@soundbucket/api`), `src/lib/auth`, `src/lib/player`
(engine, position mapping, Media Session), `src/lib/offline` (IndexedDB, OPFS, progress queue, sync,
download manager, Background Fetch handlers), `src/lib/ui`, `src/routes`, `src/service-worker.ts`
(Workbox precaching, routing, strategies only).

Import alias: `$lib` is a Vite alias plus a tsconfig `paths` entry (SvelteKit 3 removed its own).

## Bundle and offline notes

- **Types only from `@soundbucket/api`.** The app imports the package with `import type` only: any value
  import pulls zod and every schema into the bundle. Responses are not schema-validated at runtime; each
  call names the top-level keys it needs (`expect: ["items[]"]` in `src/lib/api/client.ts`) and a
  response without them fails cleanly as `bad_response`. The few runtime values the app needs (Home
  constants, `isAdminScope`, the YouTube notice, `normalizeLegacyPreferences`) are copied in
  `src/lib/api/shared.ts`; `shared.test.ts` fails when they drift from the package.
- **The service worker stays small**: it may import only framework-free modules (`src/lib/offline/*`,
  `src/lib/api/urls.ts`), never the API client. It never waits for `/api/web-config` before serving a
  page: the dev "zero cache" flag counts as off until the answer is in (`src/lib/offline/dev-mode.ts`).
- **Precache**: the shell, every page and every chunk they can `import()` (player overlays, Share sheet),
  and the Latin font subsets. Admin, upload, Drive and setup pages are left out
  (`src/lib/offline/precache-plan.ts`, list computed by `vite.config.ts`): they load when opened online
  and show "You're offline" otherwise. Fonts: Inter, Space Grotesk and Roboto without their
  extended-Latin, math and symbol subsets (rarer letters use the system font); cover placeholder letters
  use the display face.
- **Covers**: browsing fills `sb-covers-v1` (first in, first out, 600 entries); downloads keep theirs in
  `sb-covers-pinned-v1`, which browsing never evicts and which is pruned when downloads are removed.
- **Sign-out** (`src/lib/sign-out.ts`) clears the browse covers and the in-memory caches; downloads stay.
  Queued progress, bookmarks and plays carry the account that recorded them (IndexedDB version 4) and are
  sent only while that account is signed in.

## Step-up (asking for the password again)

Some admin actions (password reset, turning off a member's two-factor, making an admin) need the
admin's own password, plus an authenticator code when they have two-factor on. `withStepUp` in
`src/lib/auth/step-up.svelte.ts` runs the call, and on 403 `step_up_required` opens
`StepUpDialog.svelte` (mounted on the Admin page) for exactly the `factors` the server named, then repeats
the call with the proof. A wrong answer (`step_up_failed`) shows "Wrong password or code" and keeps the
dialog open; Cancel throws `StepUpCancelled` and changes nothing. Nothing is stored: the fields are
cleared when the dialog closes. The admin's own row has no reset buttons (the server refuses with
`self_target_refused`); it links to Account security. Regenerating recovery codes sends the authenticator
code as `code`. A 429 shows "Too many attempts. Try again in N minutes." from `Retry-After`.

When the server lists `passkey` in `factors`, the dialog also offers **Use a passkey instead**: a fresh
assertion (`POST /api/me/passkeys/step-up`) replaces the password and the code. A failed one
(`invalid_passkey`) keeps the dialog open with "That passkey didn't work. Try again."

## Passkeys

Sign-in, step-up and Account & security support passkeys (WebAuthn: security keys, password managers
such as 1Password, device passkeys). See `docs/API.md` "Passkeys".

- **Where the code is.** `src/lib/auth/passkeys.ts` is small and statically imported: `passkeySupport()`
  (`server_off`, `browser`, `wrong_host`, `ok`), `PreparedCeremony`, error texts. The WebAuthn half,
  `src/lib/auth/webauthn.ts`, is loaded with `import()` on first use, so it is not in the startup bundle
  (it is precached with the login and account pages). It converts base64url by hand both ways and never
  relies on `parse*FromJSON` or `credential.toJSON()` (older iOS Safari and password-manager extensions
  lack them). The endpoints are in `src/lib/api/passkeys.ts`, not `client.ts`, for the same reason.
- **Prepared ceremonies.** Safari wants `navigator.credentials.get/create` to start inside the tap, so
  options are fetched ahead (when the button appears) and the module is loaded ahead too. A ceremony
  lives 5 minutes and is spent by any attempt the server sees, so options are used once and replaced
  after every try and after 4 minutes.
- **Login.** "Sign in with a passkey" shows only when `GET /api/version` says passkeys work here and
  the browser has WebAuthn. Where `isConditionalMediationAvailable()` is true, a conditional request
  offers saved passkeys in the username field's autofill (`autocomplete="username webauthn"`); the
  button and a password sign-in abort it first. It re-arms after any failure, every 4 minutes while
  visible, and on `visibilitychange`. A cancel is silent. After sign-in it continues exactly like a
  password sign-in (`next`, `mfaSetupRequired`).
- **Account & security → Passkeys** (`PasskeySection.svelte`): list, rename, remove (confirm), add
  (confirm it's you, then the browser prompt, then a name), the limit of 10, rows made for another host
  (only Remove), and why passkeys are off (admins see the reason). Password change, regenerating
  recovery codes, turning two-factor off and starting two-factor setup accept a passkey instead of the
  password.
- **Admin user detail** (`src/lib/admin/AdminPasskeys.svelte`): count, list, remove one, remove all.
  The reset-link box says a reset does not remove passkeys.
- **Invite and first-run setup** show one skippable "Add a passkey" screen (`PasskeyOffer.svelte`)
  when the new session is not restricted; the password just typed is the step-up.
- **Consent** (`/connect/authorize`): "Use a passkey instead" next to the code for admin scopes, when
  the server sets `passkeyAllowedForAdminScopes`.
- **Service worker**: passkey GETs go through the network-only route, ceremony POSTs are never
  intercepted (`sw-passkeys.test.ts`). Nothing about passkeys is stored in IndexedDB or localStorage.
- **Offline**: every passkey button is disabled; nothing here works without the server.

## Installing the app

In-app help at `/library/install` ("Install the app"), linked from the sign-in and invite pages. It loads
no data, so signed-out visitors can read it (`OPEN_EXACT` in `src/lib/auth/guards.ts`). The visitor's
device comes first, the others under "Other devices":

- **iPhone and iPad:** open the site in Safari (iOS 16.4 or later: Chrome and Edge also work, through
  their Share menu). Tap Share, then **Add to Home Screen**, keep **Open as Web App** on, tap **Add**.
  Offline downloads and background audio work best from the home-screen app. iOS can clear an app's
  offline files if it isn't opened for a few weeks.
- **Android (Chrome, Edge, Samsung Internet):** where the browser offers an install prompt, the page shows
  **Install SoundBucket**. Otherwise: the ⋮ menu, then **Install app** or **Add to Home screen**.
- **Computer:** Chrome and Edge show an install icon at the right of the address bar, or use the menu and
  choose **Install SoundBucket**. Safari 17 or later on a Mac: **File → Add to Dock**. Firefox on a
  computer can't install web apps; use it in a tab.

The install prompt is kept app-wide (`src/lib/install.svelte.ts`, started from `src/routes/+layout.svelte`).
Platform detection is in `src/lib/install-platform.ts`; iPadOS reports as a Mac, so it is detected by touch
points. Library hides its "Install the app" row when the app already runs installed (display-mode standalone).

## Playwright smoke test

`e2e/smoke.spec.ts` signs in, opens a book and starts playback against a running server with a scanned
fixture book, so it is driven by `e2e/run.mjs` (starts MinIO through the server integration helpers).
It uses Chromium; set `PW_CHROMIUM=/usr/bin/chromium` to use a system browser.

## Manual browser checklist (none of it run yet)

Each section below is written but unchecked. Run on Android Chrome against a real deployment (HTTPS):

- [ ] Install the app from Chrome (manifest, icons, standalone display).
- [ ] Lock-screen and notification media controls: play/pause, -15 s, +30 s, scrub, previous/next chapter.
- [ ] Playback continues with the screen locked and the tab in the background.
- [ ] Airplane mode: a downloaded book plays, seeks, and progress and bookmarks queue.
- [ ] Back online: queued progress and bookmarks sync (check another device).
- [ ] Background Fetch download finishes with the app closed, and the book is playable afterwards.
- [ ] A book with more than 4 files downloads fully (batches).
- [ ] Session expiry during a download shows "Sign in again to continue"; after sign-in the rest resumes.
- [ ] Whether Chrome keeps the `Cache-Control: no-store` download responses long enough for the worker to read them.
- [ ] Wi-Fi-only switch holds downloads on cellular.
- [ ] Update toast: deploy a new version, "Update available, tap to refresh" appears, no reload during playback.
- [ ] `navigator.storage.persisted()` result shown on the Downloads screen.
- [ ] Other-device offer: "Continue from 42:10 (other device)?" appears only while paused.

### Passkeys

Needs an https server whose `SB_PUBLIC_URL` host is the one opened (the test instance works).

- [ ] Desktop Chrome + 1Password: add a passkey in Account (save to 1Password), sign out, sign in with the
  button, then from the username autofill row.
- [ ] Desktop + USB security key: add (set a PIN if asked), sign in, remove it, sign-in then fails with
  the "isn't set up for this server" text. A key without a PIN, refusing to set one: "can't be used".
- [ ] iPhone, Safari tab: add with iCloud Keychain; sign in by button and by autofill.
- [ ] iPhone, installed PWA: sign in with that passkey; add a second one inside the PWA; NFC key.
- [ ] Android Chrome and the installed PWA: add with Google Password Manager, sign in; repeat with
  1Password as provider.
- [ ] Step-up with a passkey: change password, turn off two-factor, admin reset link, MCP consent with
  admin scopes.
- [ ] Admin: remove one and all passkeys of another user. Another host name: no button, Account explains.

### Music (phase 3)

- [ ] Lock-screen and notification controls during music show previous/next (no seek buttons); a book restores -15 s/+30 s.
- [ ] Background album playback across track changes with the screen off. The `ended` to next-`src` hand-off in a hidden tab is the main risk; a short gap between tracks is expected (no gapless playback).
- [ ] Book to music and back: start a track while a book plays, check the book's progress landed (Home, Continue listening, Resume), then start the book again and check its own saved speed returns.
- [ ] Airplane mode: a downloaded album and a downloaded playlist that share tracks both play; tracks that are not downloaded are skipped and shown as unavailable; the offline banner reads "Offline. Showing downloaded music."
- [ ] A Background Fetch album download finishes with the app closed.
- [ ] Remove an album that shares files with a downloaded playlist: the playlist still plays, the Downloads total counts shared files once.
- [ ] Add to playlist from Album, Songs, Playlist rows and the full player; "Already added" and name-taken behave; offline the sheet says playlists need the network.
- [ ] Reorder a playlist by dragging the handle (touch) and with Move up / Move down; the order persists after reload.
- [ ] Home chips (All / Books / Music) and the shortcut tiles open the right screens.
- [ ] Stale downloads: change a playlist on another device; Downloads and Playlist detail offer "Update download".

### Podcasts (phase 4)

Run on Android Chrome against a deployment that has a podcast library, a
feed with direct `https:` enclosures, a feed with `http:` (or publisher-blocked) enclosures and, for the
video items, a feed with MP4 enclosures.

- [ ] A direct `https:` episode plays straight from the publisher (no `/api/episodes/:id/fetch` request in the network log). An `http:` enclosure, or one the publisher blocks from the browser, falls back to the proxy once and keeps playing at the same position.
- [ ] Lock-screen controls for an episode: play/pause, -15 s and +30 s, scrub; **no** previous/next buttons. Title is the episode, artist and album are the show, artwork is the show cover.
- [ ] Background playback with the screen off continues, and the position survives killing and re-opening the app (Resume from Home).
- [ ] A **video episode** plays as audio with the screen off. Tap **Watch**: the video opens at the same second. Enter **picture-in-picture**, close the PiP window: back to audio at the same second (within 1 s). Also check Close, Back and the video ending.
- [ ] If the browser refuses the automatic resume after leaving Watch, the player stays paused and the toast says "Tap play to continue".
- [ ] Airplane mode: a downloaded episode plays and seeks; progress queues and syncs after reconnecting (check from another device). The Podcasts tab reads "Offline. Showing downloaded episodes." and Add podcast and Subscribe are disabled with "You're offline".
- [ ] A Background Fetch episode download finishes with the app closed, and the episode plays offline afterwards.
- [ ] A **video episode** downloaded from a show that does not keep video downloads as audio only ("Preparing audio" first); Watch is then disabled offline with "Video isn't downloaded". An AC-3-in-MP4 episode says "Audio can't be extracted. Stream it instead." and offers no download.
- [ ] Auto-download: switch a show to Latest 1 or Latest 3, open the app on Wi-Fi: the newest unplayed episodes download. On mobile data (Wi-Fi-only on) nothing downloads. An episode removed by hand does not come back. With Chrome's periodic sync allowed, an episode published while the app is closed is fetched within about 12 hours.
- [ ] Downloads > Remove finished podcast episodes: Never keeps everything; "Right after finishing" removes an episode when it ends; the 1 day and 7 day options remove on the next app start or foreground after the delay. Server data is never touched.
- [ ] Preserve is disabled with the read-only message on a read-only bucket (the test instance) and works on a writable one; Keep on server in the episode sheet says the same on a read-only bucket.
- [ ] As a listener: Podcasts tab, show screen and Subscribe/Unsubscribe work, and Add podcast is there (any listener can add a show). With no podcast library, an admin sees the link to `/library` and a listener sees "Ask an admin to set up a podcast library." A new show's cover appears within about a minute, without a reload. With no storage allowance, or a full one, "Save episodes to storage" is greyed out with the reason and Stream still adds. There is no Change on the Episodes card of a show you did not add, no feed link and no Remove.
- [ ] As a manager: add a feed by URL and by search (the results show no images), change the storage mode, Refresh now, Copy feed link ("Copied", the link is never shown), Remove podcast (the preserved copies stay unless the checkbox is ticked).

### Uploads, quotas and user libraries (phase 5)

Run on Android Chrome against a writable deployment behind Cloudflare, plus the read-only test instance.
Unit and component tests cover the logic; none of this has been run on a real phone.

- [ ] A 1 GB `.m4b` over Wi-Fi through Cloudflare with 50 MiB chunks: the bar moves, "Chunk N of M" counts up, the file ends as Added with an Open link to the book, and Your uploads lists it.
- [ ] Airplane mode in the middle of an upload: the queue says "Paused, waiting for a connection"; switching it off resumes from the last finished chunk without a click.
- [ ] Close the tab mid-upload, reopen Upload: the "Unfinished upload" card shows the chunk count; choose the same files again and it continues; choosing a file with the same name but another size is refused with a plain sentence.
- [ ] Screen off during an upload: with the Wake Lock the upload keeps going while the screen is on; note what happens when the screen is turned off (Chrome may throttle or end it) and that the resume card recovers it.
- [ ] A multi-album music batch (two tagged albums, one untagged file with Artist and Album typed, one cover): every album lands in its own folder, and the result shows up after the scan with the right album artists.
- [ ] The read-only test instance: a non-admin has no Upload row on the Library tab and no New library button on Account; an admin sees "Turned off: storage is read-only", and the screen shows only the explanation. Network log: no request to an upload route is sent.
- [ ] Quota: with the allowance nearly used, choosing too many files blocks Start with the per-total message; an over-limit user sees "Over your limit. New uploads are blocked."; Account shows the over-limit line.
- [ ] Remove an uploaded album from Your uploads: the confirm names the bytes it frees, the toast says "Removed. Freed …", the album disappears from Music and a playlist entry for it shows as unavailable; a book keeps its listening progress.
- [ ] As an admin, lower a user's storage allowance while they upload: their remaining files end rejected with "Not enough storage allowance" and earlier files stay added.
- [ ] Sign out (or revoke the session) mid-upload: the sign-in screen appears, and after signing in again the upload continues by itself.
- [ ] Library tab, as an admin: the Storage bars (each library, Total, and Your uploads against the allowance), and the note "Admin tools are in the Admin tab." No Admin row and no Libraries section.
- [ ] Admin tab, as an admin: it shows after Library in the bottom tabs (six columns; labels fit at 320 px), the desktop sidebar and the Classic drawer (before Settings). The Libraries section (Rename, Rescan, "Owned by" badge, Delete with the warning), New library, and Uploads in progress with Abort are there, under the Users list. A non-admin sees no Admin tab, and `/library/admin` redirects to `/admin`.
- [ ] Admin (now Users and Invites only): the Invite form (Listener, can upload; Libraries they can create; Storage allowance) and the user detail "Uploads and storage" section and Can upload switch.

### Google Drive libraries (phase 6b)

Automated tests cover the wizard logic, wording and component states against the fake server and mocked
API; this list has not been run on a phone against a real Google account.

- [ ] Real Android Chrome, through Cloudflare, mode A against a real Google account: the redirect address copied
  from the wizard matches the Console exactly; Connect with Google returns to the wizard; the library is created
  and scanning starts.
- [ ] Testing-mode behaviour: a connection left in Testing for 7 days shows the 7-day sentence on Reconnect; an
  In-production app does not.
- [ ] A 1 GB `.m4b` from a Drive library plays with seeks; pausing and resuming works on mobile data.
- [ ] Revoke the app in Google Account → Security → Third-party access, then open the library: Needs reconnect shows
  and Reconnect restarts the flow.
- [ ] Upload to a Drive library on mobile data: the quota bar is replaced by "Saves to your Google Drive"; the part
  progress moves one part at a time; a dropped connection resumes from the last finished part.
- [ ] Service account on a My Drive folder: the folder check says uploads are off with the Shared Drive sentence, and
  the Upload screen shows the reason panel with "Use a Shared Drive: how".
- [ ] A user without the Can connect Google Drive toggle has no Google Drive row on the Library tab and can't open
  the connect wizard (it says an administrator has not enabled it).
- [ ] Admin: the invite form shows the Can connect Google Drive switch (and the cap field when on); the user detail
  shows the switch and "Google Drive libraries" with the cap; a save that leaves them alone sends no Drive fields.
- [ ] The service worker does not intercept `/api/drive/**` (DevTools → Network: the OAuth return is a plain navigation).

### Snippet sharing

Run on a phone and a desktop browser against a server with sharing on (the default) and one with `SB_SHARES_ENABLED=false`.

- [ ] Sharing off: no "Share a clip" anywhere (song and episode menus, album rows, book and sermon pages, both full-screen players), no My shares row, no Shares tab in Admin.
- [ ] Song menu, "Share a clip": the sheet opens with 30 s selected; the two handles move with arrows (1 s) and PageUp/PageDown (10 s) and by touch; the nudge buttons work; Tab stays inside the sheet.
- [ ] Preview pauses the main player, plays only the selection, stops at its end, and leaves the queue and the saved position alone.
- [ ] An item longer than the slider's span (10 minutes, or the server's cap for that kind when it is longer): the overview bar appears and dragging it moves the selection with the span. With a 2-hour spoken cap, a 45-minute episode has one slider over all of it and the whole episode can be selected.
- [ ] A multi-file audiobook: starting a clip near the end of a file says the clip stops there, and the link plays only that.
- [ ] Create link: "Preparing your clip…", then the link with Copy (and Share… on phones). Open the link in a private window with no sign-in: the page plays the clip. Opening `/s/...` with the app installed still gets the server's page, not the app.
- [ ] Library, My shares: Copy and Revoke (with confirmation); a revoked link then shows the "ended" page.
- [ ] Share a playlist: the playlist page's ⋯ menu (manual and smart) and the ⋯ button on Liked Songs have "Share playlist" when sharing is on and the server's playlist size limit is above 0; with the limit at 0 (`SB_SHARE_PLAYLIST_MAX_TRACKS=0`) it is gone. It is also absent on an empty playlist and on Downloaded.
- [ ] The sheet has no slider: it says "Anyone with the link can listen to the N songs in this playlist ...", the real number of days, and "Each song plays for up to ..." only when a song is longer than the cap (on Liked Songs with the list not fully loaded, whenever the cap is under 10 minutes). Create link, Copy and Share… (phones) work; the link plays the songs in order in a private window.
- [ ] A playlist over the limit says "This playlist has more than N songs, which is the most that can be shared."; offline, the entry is disabled with the "needs a connection" hint.
- [ ] Library, My shares, and Admin, Shares: a playlist link shows the playlist icon, "Playlist · N songs" and no time range; Copy and Revoke work.
- [ ] Admin, Shares: the top line reads "Cached audio: X of Y", plus "clips not played for N days are removed" when `SB_SHARE_CACHE_IDLE_DAYS` is above 0 (nothing about days when it is 0). Play a link, reload: its row shows "Cached audio: ..." and the total grows.
- [ ] Admin, Shares, "Clear cache": the sheet says links keep working and the audio is rebuilt when next played; confirm, and the line and the rows drop to 0 (audio played in the last few minutes is kept and the toast says so). Open a cleared link in a private window: it still plays.
- [ ] Admin, Shares, a row with cached audio has "Clear audio": it asks first (Cancel clears nothing), then empties just that row's size, the link still plays, and the row has no such button when nothing is cached.
- [ ] Waiting for audio: with the network throttled, start a song, a book and an episode. A ring turns around the play button (mini player, desktop bar and full player) until sound starts, and again if playback runs dry mid-way; it stops on pause.
