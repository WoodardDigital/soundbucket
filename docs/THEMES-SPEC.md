# Themes and responsive layout: spec

Approved 2026-11-12. Mockups: `docs/mockups/themes/*.dc.html` (the same canvas is at
https://claude.ai/artifact/RNr4dDxWgPyYbiJmPdWAkp). Each `.dc.html` file is plain HTML with inline
styles; read the markup for exact colours, sizes and structure.

Two goals ship together:

1. **Theme picker.** Each account picks one of two themes in *Library → Account & security*:
   - **Modern theme** (`modern`): today's dark look, bottom tabs. The default. No light variant.
   - **Classic theme** (`classic`): top app bar, side menu (drawer), square-ish cards with
     shadows, full-width player bar, round accent buttons. It has a scheme: **Light**, **Dark** or
     **Match device** (`light | dark | system`, default `system`).
2. **Responsive on every screen** (both themes): phones stay as they are today; tablets and desktops
   use the width instead of a 720 px column.

Same data, routes, libraries, playlists and progress in both themes; only the look and navigation
change. User-facing copy must call them "Modern theme" and "Classic theme" and nothing else;
no third-party logos or artwork anywhere.

## 1. Preference (server + API)

- `packages/api/src/index.ts` `UserPreferences` gains:
  - `theme: z.enum(["modern", "classic"]).optional()`
  - `classicScheme: z.enum(["light", "dark", "system"]).optional()`
- `PATCH /api/me/preferences` already merges; no new validation beyond the enums. Missing = default
  (`modern`, `system`). `GET /api/me` returns them in `preferences`.
- No migration needed (the `preferences` column is JSON text).
- Tests: extend `apps/server/test/unit/http-preferences.test.ts` (accepts both keys, rejects bad
  values, merge keeps other keys).

## 2. Applying the theme (web)

- The root element carries `data-theme="modern|classic"` and, for classic, `data-scheme="light|dark"`
  (the *resolved* scheme: `system` follows `matchMedia("(prefers-color-scheme: dark)")` and updates
  live when it changes).
- `apps/web/src/lib/theme.svelte.ts` (new): reads `session.prefs`, resolves the scheme, writes the
  attributes, sets `<meta name="theme-color">` and `<meta name="color-scheme">` to match, and saves
  `{theme, scheme}` to `localStorage["sb.theme"]` (wrapped in try/catch).
- No flash on load: `apps/web/src/app.html` gets a tiny inline `<script>` in `<head>` that reads
  `localStorage["sb.theme"]` and sets the attributes before first paint (try/catch; defaults to
  modern). The server's CSP already allows inline scripts in `index.html` by hash
  (`apps/server/src/http/web.ts` `inlineScriptHashes`), so nothing else changes there; keep the
  script small and static.
- Signed out (login, setup, enrol, invite): use the last stored theme, else modern.
- Offline: the IndexedDB prefs snapshot already used by default views also covers these keys.

## 3. Colour tokens

- Every colour in components comes from a CSS variable. Replace the hard-coded hex values in
  `.svelte` files (about 50, in ~30 files: `grep -rn "#[0-9a-fA-F]\{3,6\}" apps/web/src --include=*.svelte`)
  with existing tokens or new ones added to `app.css` (for example `--offline-bg`, `--offline-text`,
  `--warn-*`, `--overlay-scrim`). The Modern theme's computed colours must not change.
- New structural tokens (Modern values keep today's look): `--radius-card` (Modern: current
  radius; classic: `2px`), `--card-shadow` (Modern: `none`; classic: `0 1px 3px rgba(0,0,0,.18)` light,
  `none` dark), `--topbar-bg`, `--topbar-text`, `--nav-bg`, `--nav-active-bg`, `--nav-active-text`,
  `--player-bg`, `--fab-bg`, `--fab-text`.
- classic light (from `Main.dc.html`): bg `#f1f1f1`, surface `#ffffff`, text `#212121`, secondary
  `#616161`, borders `#e0e0e0`, accent `#c2570c` (white text on it), top bar `#c2570c` with white
  text, nav `#ffffff`, active nav item bg `#eeeeee` text accent.
- classic dark (from `MainDark.dc.html`): bg `#121212`, surface `#1e1e1e`, nav `#1a1a1a`, text
  `#ececec`, secondary `#b3b3b3`, borders `#2a2a2a`, accent `#f08a3e` (text on it `#1a0d03`),
  top bar `#212121` with a 3 px accent bottom border, player bar `#212121`.
- classic font: Roboto. Add `@fontsource-variable/roboto` (pin an exact version like the other
  fontsource packages) and use it only under `[data-theme="classic"]`.
- All text meets 4.5:1 contrast in all three palettes (check secondary text on surfaces).

## 4. Breakpoints and shell

Breakpoints: **phone** < 700 px, **tablet** 700–1099 px, **desktop** ≥ 1100 px. Replace the single
`--col: 720px` cap: content width becomes `min(100%, 1280px)` on tablet/desktop with 24–32 px gutters;
reading-heavy pages (Account, Library settings, forms, book description text) keep a ~720 px max.

### Modern theme

- Phone: exactly today (bottom TabBar, mini player above it).
- Tablet: same structure, full-width content, grids gain columns.
- Desktop: TabBar becomes a **left sidebar** (same five links, vertical, icon + label, ~232 px wide,
  `--surface` background); the mini player becomes a **full-width bottom player bar** (art + title
  left, controls centre, time/queue right), reusing the existing mini-player state and actions.

### Classic theme (see `Main.dc.html`, `Library.dc.html`, `Phone.dc.html`)

- **Top app bar** on every chrome page: ☰ menu button, section title (Listen now / Music library /
  Audiobooks / Sermons / Podcasts / Library), a search field (desktop/tablet; an icon button on phone) that
  goes to `/search?q=…`, and an avatar button linking to `/library/account`.
- **Drawer** (side menu): Listen now `/`, Music library `/music`, Audiobooks `/books`, Sermons `/sermons` (only when the account can reach a sermons library), Podcasts
  `/podcasts`; divider; "Playlists" heading and the user's playlists (from the existing playlists
  API, max ~8, links to `/music/playlists/[id]`); divider; Library `/library`, Upload
  `/library/upload` (only when uploads are available), Settings `/library/account`.
  - Desktop: always visible, 240–256 px, beside the content.
  - Phone/tablet: hidden; ☰ opens a slide-over with a scrim; closes on navigation, scrim tap
    and Escape; focus moves in and back to ☰ on close.
- **No bottom tab bar** in classic at any width.
- **Player bar**: full width at the bottom, thin progress line along its top edge, round accent
  play/pause. Phone: compact (art, title, play/pause, next) like `Phone.dc.html`.
- On `/music` the Albums grid gets a round **Shuffle all** button (FAB) bottom-right, wired to the
  existing shuffle-all action if there is one (else shuffle the visible albums' songs via the
  existing queue API; if neither exists, leave it out and note it).
- On `/music`, classic shows the Overview/Artists/Songs choice as uppercase tabs in the top bar's
  second row (`Library.dc.html`). Modern keeps its current tabs.
- Cards: `--radius-card` and `--card-shadow`; album/book/podcast tiles show a round play button
  overlay on the art in classic (`Main.dc.html` "Recent activity").

## 5. Every screen, responsive (both themes)

- Grids (`Home`, `Books`, `Music` overview/albums/artists, `Podcasts`, search results): `repeat(auto-fill,
  minmax(150px, 1fr))` on phone as now; `minmax(176px, 1fr)` from tablet up; tiles may grow to ~240 px.
- Detail pages (book, album, artist, playlist, podcast): on desktop, a two-column layout (art + key
  actions left, ~320 px; tracks/chapters/episodes/description right). classic album page follows
  `Album.dc.html` (art card with the play button on its edge, text action buttons, track table).
- Full-screen players (`PlayerOverlay`, `MusicPlayerOverlay`, `EpisodePlayerOverlay`) on desktop:
  art left, controls/chapters right, centred, max ~1100 px; not a stretched phone layout.
- Sheets (`Sheet.svelte`) on desktop: centred dialog (max 560 px) instead of a bottom sheet.
- Library, Admin, Account, Upload, Drive pages: two-column cards where it helps on desktop, else a
  centred ~720 px column.
- Login/Setup/Enrol/Invite: centred card on tablet/desktop.
- No horizontal scrolling at any width from 320 px up; wide tables scroll inside their own box.

## 6. Account page: theme picker

Follow `Account.dc.html`: a **Theme** card above *Default views* with two radio cards (mini preview,
name, one-line description): "Modern theme" (Dark, bottom tabs, built for phones.) and "Classic
theme" (Side menu, card grids, player bar. Light or dark.). When classic is chosen, a "Classic:
light or dark" segmented radio group appears: Light / Dark / Match device. Changes apply instantly
and save via `PATCH /api/me/preferences` (same pattern as Default views, including the offline
behaviour). Real `<input type="radio">` inside `<label>`s, keyboard reachable.

## 7. Tests and checks

- Existing web tests keep passing (Modern phone layout unchanged). Update selectors only where
  markup had to change, never to weaken an assertion.
- New tests: theme store (resolves `system`, writes attributes, localStorage fallback), Account theme
  card (saves the right patch), classic shell (drawer opens/closes, Escape, links), desktop sidebar
  rendering (Modern) via a mocked `matchMedia`/width where the component uses it.
- From the repo root: `npm run typecheck`, `npm test`, `npx biome check .` (0 errors) all pass.

## As built

### Stage A (preferences, theme store, tokens, Account card)

Done in commit `574b340` ("Themes: Modern or Classic (light/dark), and tablet/desktop layouts on every
screen"; the first commit to touch `theme.svelte.ts`). Stage B added `--accent-text` (Modern and classic dark: same as
`--accent`; classic light: `#a84a0a`, 5.4:1 on `#f1f1f1`). Accent-coloured text/icons read
`--accent-text`; fills (buttons, progress, FAB, focus ring) keep `--accent`. New tokens:
`--overlay-scrim`, `--cover-radius` (classic: 2px, Cover reads it), `--page-max`, `--side-w`,
`--drawer-w`.

### Stage B (sections 4 and 5)

**Shell** (`routes/+layout.svelte`)
- `lib/ui/viewport.svelte.ts`: `viewport.tablet/desktop` from `matchMedia` (700/1100 px) and
  `playerBar.on` (classic at every width, Modern on desktop). Used only to choose components;
  layout itself is CSS media queries.
- Content column: `.col` is 720 px on phone (unchanged) and `--page-max` (1280 px) from 700 px, with
  8 px (tablet) / 16 px (desktop) extra padding on top of each page's own 16 px (24 / 32 px
  gutters). Reading pages cap themselves at `--col` (Library, Admin, Account, Upload, Downloads, auth
  cards, book description).
- Modern: phone/tablet unchanged (bottom `TabBar`, mini player); desktop `SideNav` (232 px) plus a
  full-width player bar. `lib/ui/nav.ts` holds the shared five tabs.
- Classic: `TopBar` (menu, section title, search field that goes to `/search?q=`, avatar), a
  `Drawer` (persistent at >= 1100 px; slide-over below with scrim, Escape, Tab trap, focus in and
  back to the opener, closes on navigation), no bottom tabs. Drawer lists the user's playlists
  (max 8, refreshed per navigation, skipped offline or without a music library) and shows Upload
  only when `session.uploadRow === "on"`.
- `PlayerBar.svelte`: the full-width bar (progress line on top, art + title, controls, time,
  expand). The three mini players render it when `playerBar.on`, passing their own engine's state
  and actions (book: prev/back 15/play/forward 30/next chapter; music: shuffle/prev/play/next/repeat;
  episode: back 15/play/forward 30). Phone (classic) keeps art, title, play and next/forward only.
- `/music` in classic: Overview/Artists/Songs become uppercase tabs in the top bar's second row (the
  page registers them in `lib/ui/chrome.svelte.ts`), and a round **Shuffle all** button appears on
  the Overview. There was no shuffle-all action, so `shuffleAll()` in `lib/music/play.ts` pages up
  to 1000 songs from `GET /api/tracks` (newest first) into a virtual playlist and starts it with the
  existing `playContext(..., { shuffle: true })`.
- Cards (album, book, show): `tile-card` / `tile-text` global classes in `app.css` give the classic
  card look; `CardPlay.svelte` is the round decorative play button on the art (the card stays the
  link).
- `/search` reads its initial query from `?q=` and follows later changes to it. In classic the Home
  page hides its own search and avatar buttons (the top bar has them).

**Screens (section 5)**
- Grids: `minmax(176px, 1fr)` from 700 px, phone untouched; Home resume row is a card grid from 700
  px; long lists go two-column at 1100 px.
- Detail pages (book, album, artist, playlist, podcast): 320 px left column + content from 1100 px.
- Full-screen players: two-column (art left, controls right, max ~1100 px) from 1100 px, larger
  centred column on tablet; video overlay padding only.
- `Sheet`: centred dialog (max 560 px) from 700 px.
- Auth pages: centred surface card from 700 px.

**Deviations / left out**
- The classic album page is the two-column desktop layout with classic card styling, not the exact
  `Album.dc.html` (no labelled text action buttons "SHUFFLE / ADD TO PLAYLIST"; actions stay
  icon buttons with aria-labels).
- Settings pages are a single centred 720 px column; no two-column card layout.
- Gutters are 8/16 px on `.col` plus the pages' own 16 px.
- The Sheet becomes a dialog from 700 px (tablet too), not only desktop (spec said desktop).

### Admin tab (2026-11-12)

- Server admins get an **Admin** destination (`/admin`, icon `shield`) after Library in all three
  navigations: the Modern bottom tabs (six equal columns, labels truncate rather than wrap), the
  Modern sidebar, and the Classic drawer (lower group, before Settings). `mainTabs(isAdmin)` in
  `lib/ui/nav.ts` builds the list for both Modern navigations. The top bar titles the page "Admin".
- The users and invites screen moved from `/library/admin` to `/admin`, and the Libraries section
  moved from the Library page to under the Users list. `/library/admin` now replaces itself with
  `/admin`. Library shows no Admin row, and admins see "Admin tools are in the Admin tab." instead.
- Phone Modern grids on Home/Books/Podcasts/Search keep their existing fixed 2-3 columns (only
  Music uses auto-fill 150 px); changing them would alter the phone look.
- Not checked in a browser: player bar and the detail pages with real data. Checked with headless
  Chromium against a mocked API: Home, Books, Music, Podcasts, Library, Account, Search at 320, 390,
  800 and 1280 px in all three palettes show no horizontal scroll; shell screenshots reviewed.

**Tests added**: `lib/ui/classic-shell.test.ts` (drawer open/close/Escape/scrim/focus/links, top bar
search), `lib/ui/viewport.test.ts`, `lib/ui/player-bar.test.ts`, `routes/layout-shell.test.ts`
(Modern phone/tablet/desktop sidebar via mocked `matchMedia`, classic phone/desktop),
`routes/music/music-classic.test.ts`, `lib/music/shuffle-all.test.ts`,
`routes/search/search-query.test.ts`.
