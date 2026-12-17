# Sermons section

Sermons are a first-class kind, separate from Books everywhere: their own `libraries.kind = 'sermon'`
and `items.kind = 'sermon'` (one audio file per item, still backed by a `books` row and `book_files`),
their own API, URLs, pages, Android screens, Home cards, search group and MCP kind. A sermons library
is scanned by `groupSermons`. Every books query filters on `items.kind = 'book'`, so a sermon can
never show up as a book by omission.

## Recognising sermons

- Library: `libraries.kind = 'sermon'` (`libraries.book_layout` is `folders`, a book-only column).
  `/api/me` and the admin library lists send `kind: "sermon"` and still send `bookLayout: "folders"`.
- Item: `items.kind = 'sermon'`.
- **Legacy input.** Already-installed clients (Android 0.3.x admin screens, older web) send
  `{ kind: "book", bookLayout: "sermons" }` to create and `{ bookLayout: "sermons" | "folders" }` to
  patch (rename screens only ever send `{ name }`). `resolveKindLayout` in
  `apps/server/src/auth/libraries.ts` translates a create once: it becomes kind `sermon`. A patch
  that would change the type (`sermons` on a book library, `folders` on a sermons library, or a
  different `kind`) is refused: `400 kind_immutable`. When `kind` is also sent, the pair resolves as
  on create, so echoing a library's own `{ kind: "sermon", bookLayout: "folders" }` is a no-op. The matching no-op (`folders` on a book
  library, `sermons` on a sermons library) succeeds. `bookLayout: "sermons"` on `music` or
  `podcast` is `400 invalid_book_layout`.
- **Migration 0032** converted existing installs in place (ids kept, so links, progress, downloads,
  bookmarks, play history, grants and the search index survive): items of `book` libraries with
  layout `sermons` became `sermon`, then those libraries became kind `sermon` with layout `folders`.
  `progress` and `play_history` rows keep `target_type = 'book'` (the shared playback machinery);
  no other table stores a kind. A sermon pinned on Home is stored as a `book` pin and still shows,
  as a sermon card; a pinned sermons library opens the Sermons section. The `booksLibrary`
  preference that pointed at a sermons library resolves to nothing on read.
- **A library's type is fixed at creation.** No path changes `book` to `sermon` or back (admin or
  owner PATCH, legacy `bookLayout`, MCP). Switching would regroup the files into different items (one per file instead of one per folder, or per album), so progress, downloads and pins would not carry over. To change type, an admin removes the library
  and adds the folder again.

## Scanning

A sermons library is scanned by `groupSermons` (`apps/server/src/scan/group.ts`) on the usual schedule, with the usual guards.

- **One item per file.** Folders read `Preacher/[Series/]file`: the first folder is the preacher (stored as the author),
  a second folder is the series, and a leading number in the file name is the position in the series. Folders deeper than
  two levels are ignored with a warning in the scan run. A file at the library root has no preacher.
- **Title.** The `title` tag, else the file name (a leading date dropped, see below). The `album` tag is never the title.
- **Cover.** The embedded picture, else the best image in the file's own folder. Audnexus lookups are skipped.
- **Date preached** is described below. A full scan is needed to (re)read it for files that did not change.
- **Uploads** into a sermons library are placed as `Preacher/[Series/]<file name>` and scanned like any other file.

## Stats, Wrapped and recommendations

Sermons are not music and not audiobooks, so they are counted in neither:

- Listening stats, Wrapped-style summaries, radio and suggestions read `play_history` rows with
  `target_type = 'track'`. Book, sermon and episode plays are not in them.
- MCP `books_in_progress` lists books (plus podcast episodes on the first page) and never sermons;
  sermons are found through MCP `search` with kind `sermons` and finished with `mark_finished`.
- Continue Listening and the shortcut tiles show in-progress sermons as sermons.
- If sermon listening time is wanted later (for example a yearly Wrapped line), join `play_history`
  to `items.kind = 'sermon'`; the rows are kept for it (see play history retention).

## Product decisions (owner, 2026-12-15)

- **Browse:** one long list, newest first, with **preacher** and **series** filter chips and a
  search box. No preacher drill-down pages.
- **Progress works like podcast episodes:** each sermon is *played* or *unplayed*, resumes where
  you left off and shows a progress bar. "Mark played" / "Mark unplayed". In-progress sermons
  appear in Continue Listening, labelled as sermons.
- **Detail page:** title, preacher, series (with its position when known), date preached, play,
  progress, mark played/unplayed, download (where downloads exist). Nothing else.
- Sermons are visible only to accounts that can reach a sermons library (unchanged).
- **Create flows.** Every flow that makes a library (Admin, the upload sheet's new library, the Google Drive wizard and
  "Add folders", Android admin, Drive setup and upload) asks for the type up front (Audiobooks, Sermons, Music or
  Podcasts where allowed) and says it can't be changed later. Libraries show the type read-only afterwards. "Add folders"
  pre-fills the type from the folder name (sermon, preaching or message; podcast; audiobook or book; music), and a name
  it does not know is left unchecked as Audiobooks.

## Date preached

New nullable column `books.preached_on` (text, `YYYY`, `YYYY-MM` or `YYYY-MM-DD`), written by the
scanner for sermons only. Precedence: a full date in the file name (`1985-03-10`, `1985.03.10`,
`03-10-1985`), then a `date` / `recording_date` / `TDRC` tag that parses as a date, then a bare year
(file name `(1985)` / `1985`, then the `year` tag). Unparseable values leave it null. Sorting
"newest first" uses `preached_on` when present, then `added_at`.

A date is read when a file is scanned. A normal scan skips files whose size and ETag did not change, so existing sermons
(scanned before migration 0031) get `preached_on` only after a *full* scan
(the **Full rescan** button next to Rescan in Admin → Libraries, which asks for a confirm, or `POST /api/libraries/:id/scan` with `{"full": true}`). Drive libraries also get a full rescan on the `SB_DRIVE_FULL_SCAN_CRON` schedule (weekly by default). A full scan keeps ids, progress and downloads.

**Title.** A leading date in the file name that `preached_on` was read from is dropped from the title
(`1985-03-10 Faith.mp3` is "Faith"); a `title` tag, when present, is used as is.

## API (`packages/api/src/sermons.ts`, routes `apps/server/src/http/routes/sermons.ts`)

All routes require a session and are scoped to the caller's accessible **sermons** libraries.

- `GET /api/sermons?preacher=&series=&q=&status=all|unplayed|inprogress|played&sort=newest|oldest|title&limit=&offset=`
  → `{ items: SermonSummary[], total, facets: { preachers: {id,name,count}[], series: {id,name,preacherId,count}[] } }`.
  Facets reflect the caller's libraries and ignore the `preacher`/`series` filters themselves
  (series facet is narrowed by `preacher` when given). `preacher`/`series` take ids from facets.
- `GET /api/sermons/:id` → `SermonDetail` (404 when not a sermon or not reachable).
- `POST /api/sermons/:id/played` body `{ played: boolean }` → the new `SermonProgress`.
  Played = progress `isFinished` (position kept at the end); unplayed clears it to position 0.
- Playback, streaming, downloads, bookmarks and progress writes keep using the existing book
  machinery internally (target type `book`; the item routes do not filter by kind). Clients may call the existing progress/playback
  endpoints with the sermon's id; nothing new is needed there.
- `GET /api/items/:id` and `/api/items` never return sermons (items are filtered by `items.kind = 'book'`; the
  compat `layout=sermons|all` query selects item kind `sermon` for older clients). The web `/books/<id>` route
  redirects to `/sermons/<id>` for a sermon id (via a light lookup) so old links keep working.

```
SermonSummary = {
  id, libraryId, title,
  preacher: { id, name } | null,
  series: { id, name, position: number | null } | null,
  preachedOn: string | null,      // as stored
  durationMs: number | null,
  coverUrl: string | null,         // same cover machinery as books
  progress: { positionMs, durationMs, played: boolean, updatedAt } | null,
  addedAt: number,
}
SermonDetail = SermonSummary & { canDownload: boolean, files: <same shape as book detail files> }
```

Preacher and series ids are the existing people / series ids behind the book's author and series.

## Home, search, MCP

- Home Continue Listening: a sermon card has `kind: "sermon"`, links to `/sermons/<id>`, and shows
  the preacher. Books rows ("continue_books", recently added books) never include sermons.
- Global search returns a separate `sermons` group (title, preacher, series match); `books` never
  includes sermons. MCP `search` gains a `sermons` kind; MCP book tools never return sermons.

## Web (`apps/web`)

- `/sermons`: the list (filters, search, status chips, infinite scroll), rows show cover, title,
  preacher · series, date preached, duration, progress bar / Played badge.
- `/sermons/[id]`: the detail page per the decisions above; Play / Resume uses the existing player
  with the sermon id (player card shows preacher as the subtitle and links back to `/sermons/<id>`).
- Sidebar entry unchanged (only with a sermons library).

## Android (`apps/android`)

- Own model/repository/Room cache for sermons (`sermons` table keyed by id, plus list paging keys),
  not the `books` table. Stale rows are pruned when a first-page refresh returns.
- `Sermons` tab: the list with preacher/series chips, search, status filter; `SermonDetail`
  destination (own route, not `BookDetail`), played/unplayed, resume, download.
- The Books tab and its cache never contain sermons; on upgrade, drop cached book rows whose
  library is a sermons library. Room is at schema 7 (both shipped in 0.4.0): v6 added the sermons tables, v7 converts cached libraries to
  `kind = sermon` (a 0.3.x app that already saw the upgraded server keeps its downloaded sermons playable).
- Versions: **0.4.0** added the Sermons tab and screens; **0.4.1** removed the post-creation Type control and
  made every create flow say the type can't be changed later; Drive setup and upload "New library" offer Sermons as a type. Older 0.3.x apps keep
  working through the legacy `bookLayout` input, but can no longer flip a library's type (`400 kind_immutable`).
- Continue Listening / Home cards and search open `SermonDetail` for `kind: "sermon"`.
