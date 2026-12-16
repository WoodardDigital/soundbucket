# Sermons section

Sermons are a first-class section, separate from Books everywhere a person can see: their own API,
URLs, pages, Android screens, Home cards, search group and MCP kind. Storage does not change: a
sermon is still an `items` row (kind `book`, one audio file) in a library whose `book_layout` is
`sermons`, scanned by `groupSermons`. Nothing outside this document's surfaces should ever show a
sermon as a book.

## Product decisions (owner, 2026-12-15)

- **Browse:** one long list, newest first, with **preacher** and **series** filter chips and a
  search box. No preacher drill-down pages.
- **Progress works like podcast episodes:** each sermon is *played* or *unplayed*, resumes where
  you left off and shows a progress bar. "Mark played" / "Mark unplayed". In-progress sermons
  appear in Continue Listening, labelled as sermons.
- **Detail page:** title, preacher, series (with its position when known), date preached, play,
  progress, mark played/unplayed, download (where downloads exist). Nothing else.
- Sermons are visible only to accounts that can reach a sermons library (unchanged).

## Date preached

New nullable column `books.preached_on` (text, `YYYY`, `YYYY-MM` or `YYYY-MM-DD`), written by the
scanner for sermons only. Precedence: a full date in the file name (`1985-03-10`, `1985.03.10`,
`03-10-1985`), then a `date` / `recording_date` / `TDRC` tag that parses as a date, then a bare year
(file name `(1985)` / `1985`, then the `year` tag). Unparseable values leave it null. Sorting
"newest first" uses `preached_on` when present, then `added_at`.

**Layout flips.** Changing a library's `book_layout` regroups its files into different items (one per file
instead of one per folder, or back), so the new items get new ids and listening progress on the old items does not carry
over. Ids, dates and progress survive a *full rescan* with an unchanged layout.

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
  machinery internally (target type `book`). Clients may call the existing progress/playback
  endpoints with the sermon's id; nothing new is needed there.
- `GET /api/items/:id` and `/api/items` never return sermons (items listing already excludes them
  with the default `layout`; make detail 404 for sermon items too). The web `/books/<id>` route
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
  library is a sermons library.
- Continue Listening / Home cards and search open `SermonDetail` for `kind: "sermon"`.
