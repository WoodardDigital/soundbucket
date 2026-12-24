# Adding a media kind

SoundBucket serves several kinds of media: music, audiobooks, podcasts and sermons. Each kind is a
**module**: it owns its API, types, URLs, pages, Android screens and cache, and how it appears in
Home, search and MCP. Kinds may share *storage and playback machinery*. They never share
*anything a person sees or a client decodes*.

This guide exists because sermons first shipped as "a book library with a layout flag" (since fixed: sermons are
their own `libraries.kind`, see section 2). They
reused the Books list, the Books detail page, `/books/<id>` URLs and the Android books cache. The
result: sermons showed under Books, opened as "Book not found", and the cache went stale. The
module rules below prevent that. Sermons (`docs/SERMONS.md`) are the worked example.

## 1. Decide what is shared and what is the kind's own

| Layer | May be shared | Must be the kind's own |
|---|---|---|
| Storage | `items`/`files` rows, Drive/S3 stores, covers (`art`) | the `libraries.kind` and `items.kind` values (see 2) |
| Scanning | listing, probing, the missing-files guard | grouping and metadata rules (`groupSermons`, sermon title precedence, `preached_on`) |
| Playback | stream/presign, progress rows, bookmarks, downloads | the player's "open this item" link and subtitle |
| API | auth, rate limits, error format | routes (`/api/<kind>`), DTOs in `packages/api/src/<kind>.ts`, the Home card variant, the search group, the MCP kind |
| Web | UI kit, player engine | routes (`/<kind>`, `/<kind>/[id]`), list and detail pages, row component |
| Android | UI kit, player, download engine | model, Retrofit API, Room tables, repository, view models, screens, nav routes |

Rule of thumb: if a person can see it, click it, or a client parses it, it belongs to the kind.

## 2. Recognise the kind in one place

A kind must be derivable from data, in one place. No client may guess it, and no kind may be recognised
through a flag on another kind's library.

- **Every kind has its own `libraries.kind` value and its own `items.kind` value.** Music is
  `music`/`album`, audiobooks `book`/`book`, podcasts `podcast`/`podcast`, sermons `sermon`/`sermon`.
  A query for one kind filters on `items.kind`, so a new query of another kind cannot leak it by
  forgetting a layout check.
- Sermons (migration 0032) used to be `items.kind = 'book'` in libraries with `book_layout =
  'sermons'`, and every books query needed an exclusion. That was the "known debt" and it is gone:
  `libraries.book_layout` is `folders` for everything now (the column is kept for old rows and
  clients; the value `sermons` is only accepted as legacy input and translated to kind `sermon`).
- What stays shared on purpose is the playback machinery: sermon items still have a `books` row,
  `book_files`, chapters and `progress`/`play_history` rows with `target_type = 'book'`, so
  streaming, downloads, bookmarks and progress writes need nothing new. Anything that *lists* or
  *counts* by kind joins `items.kind`, never `target_type`.

### A library's kind is fixed at creation

The kind is chosen once, in the create form, and no path changes it afterwards (admin or owner PATCH, the legacy
`bookLayout` toggle, MCP, Drive routes): the server answers `400 kind_immutable`. A different kind regroups the files
into different items (one per file, per folder or per album), so ids change and progress, downloads and pins would not
carry over. To change type, an admin removes the library and adds the folder again. Every UI shows the type as read-only
text after creation. A new kind therefore needs no "switch" code, only creation.

### Adding a kind: step 1 is the enums

Before any route or screen, add the kind to every enum that carries it. Missing one fails typecheck
in most places; the rest are listed here:

1. `apps/server/src/db/schema.ts`: `LIBRARY_KINDS` and `ITEM_KINDS` (and `isScannable` if it is
   scanned or accepts uploads).
2. A migration if existing rows change meaning (`UPDATE libraries SET kind = ...`, `UPDATE items SET
   kind = ...`; keep ids). Look for every other table that stores the kind (today none besides
   `libraries` and `items`; `progress`/`play_history` store a *target type*, not a kind) and add a
   migration test that starts from the previous schema (see `test/unit/migration-sermon-kind.test.ts`).
3. `packages/api`: `LibraryKind` (`index.ts`), the library kind enums in `uploads.ts`, `storage.ts`
   and `mcp.ts` (`McpAdminCreateLibraryInput`), plus the item/home/search/MCP kind enums.
4. Library create everywhere (update never changes the kind): `auth/libraries.ts` (`create`, `createDrive`,
   `resolveKindLayout`), admin routes, MCP `admin_create_library`, user libraries (`uploads/`), Drive
   libraries (`drive/libraries.ts`).
5. Scanning and uploads: which strategy a kind uses (`scan/scanner.ts`, `scan/service.ts`), upload
   placement (`uploads/commit.ts`, `uploads/sessions.ts`).
6. Every `kind ===` decision and exhaustive switch: `grep -n "kind ===\|kind !==\|libraryIds(" apps/server/src`.
   Home cards and shortcut tiles (`music/plays.ts`), search, MCP (`mcp/tools`, `ctx.libraryIds`),
   metrics (`items.libraryStats`).
7. Web: `session.svelte.ts` library getters, the admin create form (type chosen up front, read-only after), the new-library sheet and
   the Drive connect page, upload page, Downloads and offline lists.
8. Stats and recommendations: decide whether the kind counts in listening stats, Wrapped and
   suggestions, and document it. Music stats and radio read `play_history` rows with
   `target_type = 'track'` only, so books, sermons and episodes are never counted there.

## 3. Server checklist

1. **Types first:** `packages/api/src/<kind>.ts` with the summary, detail, list response, facets
   and any write bodies. Export from `index.ts`. These zod types are the contract for web *and*
   Android.
2. **Service:** `apps/server/src/<kind>/service.ts`, scoped to the caller's accessible libraries of
   that kind. Include the visibility rule (`VISIBLE`) and the progress join.
3. **Routes:** `apps/server/src/http/routes/<kind>.ts`, registered in `http/server.ts`, wired
   through `MediaHttpDeps` (`http/media.ts`) and `app.ts`. Document them in `docs/API.md`.
4. **Exclusion from other kinds:** generic endpoints must not return the kind. Filtering on
   `items.kind` does this by construction; still check:
   - `/api/items/:id` must 404 for it;
   - book lists, Home book rows and pins must leave it out;
   - add a test for each (see `test/unit/sermon-kind.test.ts`).
5. **Home:** add a card variant (`kind: "<kind>"` in `continueListening`, `type: "<kind>"` in
   customised rows) in `packages/api/src/home.ts` / `index.ts` and `routes/home.ts`.
6. **Search and MCP:** add a search group, and an MCP `search` kind in `packages/api/src/mcp.ts` and
   `mcp/tools/member.ts`. Other kinds' MCP tools must refuse its ids.
7. **Scanning (if it has its own layout or metadata):** grouping in `scan/group.ts`, metadata
   rules in `scan/metadata.ts`, a migration for new columns (drizzle-kit, so the journal and
   snapshot are included).
8. **Sharing a clip:** decide whether the kind can be shared. If it can, add it to `ShareKind`
   (`packages/api/src/shares.ts`), resolve it in `shares/targets.ts` with the kind's own
   visibility rule, pick its source file in `shares/builder.ts`, and choose its cap (music or
   spoken) in `shares/service.ts`. If it can't, `POST /api/shares` must refuse its ids; test
   either way. See "Sharing" in `docs/API.md`.

## 4. Web checklist

1. `apps/web/src/routes/<kind>/+page.svelte` (list) and `routes/<kind>/[id]/+page.svelte` (detail).
2. API client methods in `lib/api/client.ts` typed from `@soundbucket/api`.
3. Sidebar entry gated on access (see `session.hasSermons`).
4. Home cards, the search page group and the player's back-link route by kind.
5. Old URLs: if the kind's items were ever reachable under another kind's URL, redirect
   (`/books/<sermon id>` → `/sermons/<id>`).
6. "Share a clip" on the kind's detail page and in its player, hidden when sharing is off
   (`lib/shares/`).

## 5. Android checklist

1. `core/model/<Kind>.kt` DTOs that mirror the zod types **exactly**: same field names, same
   shapes (object vs list), same optionality. Decode leniently (unknown keys ignored).
2. `core/network`: a Retrofit API, registered in `NetworkFactory`/`NetworkModule`.
3. `core/database`: the kind's own tables and DAO. Bump the Room version, add a migration,
   commit the exported schema JSON, and extend `MigrationTest`. If a previous release cached
   the kind in another kind's tables, **move** what the user still needs before deleting:
   downloaded items keep their playback rows and get a row in the kind's own table; only
   undownloaded rows are deleted. Test the migration on a realistic old database that has
   downloads, progress and queued writes.
4. `core/data`: a repository whose list shows only rows that belong to the query being shown
   (not every cached row), and whose refresh prunes rows the server no longer returns.
5. `app/<kind>/`: view models, screens and their own nav route (never another kind's detail
   route). Add a `MainTab` entry gated on access.
6. Every entry point opens the kind's detail route: Home cards, shortcut tiles, search results,
   Downloads rows, Android Auto, deep links. Another kind's detail screen must redirect if it is
   handed this kind's id (a 404 there is a bug, not a dead end).
7. If player or download code only reads another kind's tables, add a thin adapter and keep it
   out of every list, with more than one guard (the kind's own table, not just a library flag).
8. "Share a clip" on the kind's detail screen and in its player (`app/shares/ShareEntry.kt`),
   hidden when sharing is off.

### Entry-point inventory

These are the places sermons leaked through, after the first module pass. Check every one for a
new kind:

- Home: Continue Listening, customised rows, pins, **shortcut tiles ("Jump back in")**, offline rows.
- Lists: the other kinds' list endpoints, their Downloaded chip and offline lists.
- The Downloads page (own group per kind).
- Search: web page, Android, MCP.
- Player: the "open item" link, offline copies.
- Android Auto: browse tree, resume and voice requests.
- Share a clip: detail page, row menus and the full-screen player, on web and Android.
- Old URLs and stale client caches (redirects, Room rows).
- Rollout order: which client versions will hit the new server, and what they get.

## 6. Contract tests: the rule that would have caught it

Web and Android are written against the zod types, so each client must have a test that decodes
**server-shaped JSON**: built from the zod schema or taken from a server test response. A fixture
written from memory doesn't count.

When sermons were built, Android decoded the Home sermon card as a book card. That failed on the
first real response, because `series` was an object, not a list, and progress used `played`, not
`isFinished`. For every response the kind adds (list, detail, facets, write responses, Home card,
search group), a client test must decode a sample that matches the server's type.

## 7. Before shipping

1. All checks:
   - server: type check, unit tests, and integration tests on Podman;
   - web: svelte-check and vitest;
   - Android: `./gradlew testDebugUnitTest lintDebug`;
   - biome.
2. An independent review (a fresh agent that did not build it) that **exercises the behaviour**:
   - list, detail and play;
   - progress and played state;
   - the kind never appears under another kind;
   - old links redirect;
   - the Android cache stays clean after upgrade.
3. Check the build against this guide, section by section.
