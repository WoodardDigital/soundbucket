package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.entity.DownloadEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import com.woodarddigital.soundbucket.core.database.entity.LibraryEntity
import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import com.woodarddigital.soundbucket.core.model.HomeResponse
import com.woodarddigital.soundbucket.core.model.ItemStreamResponse
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.SermonDetail
import com.woodarddigital.soundbucket.core.model.SermonProgress
import com.woodarddigital.soundbucket.core.model.SermonSummary
import com.woodarddigital.soundbucket.core.model.SermonsResponse
import com.woodarddigital.soundbucket.core.network.SoundBucketJson
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * Pre-ship review of the Sermons section against the real server.
 *
 * The JSON under `src/test/resources/sermons-contract/` is verbatim output of the server: it was written by
 * `apps/server/test/unit/sermons-review.test.ts` (run with `SB_SERMON_CAPTURE_DIR`), which builds a sermons library and
 * a books library through the real routes and scanner. Nothing in those files was typed by hand, so a field the server
 * names or shapes differently from the Kotlin models fails here.
 */
class SermonsReviewTest : SyncTestBase() {
    private val gate by lazy { cache() }

    private fun sermons() = RoomSermonsRepository(
        sermonsApi, db.sermonDao(), db.bookDao(), db.progressDao(), writer(), db.syncStateDao(), gate, time,
    )

    private fun books() = RoomBooksRepository(
        itemsApi, db.bookDao(), db.bookmarkDao(), db.progressDao(), db.homeRowDao(), db.albumDao(), db.podcastDao(),
        db.outboxDao(), gate, time, db.syncStateDao(),
    )

    private fun fixture(name: String): String =
        checkNotNull(javaClass.classLoader?.getResource("sermons-contract/$name.json")) { "missing fixture $name" }.readText()

    private fun tree(name: String): JsonElement = SoundBucketJson.parseToJsonElement(fixture(name))

    // --- the contract, field for field ---

    /** Unknown keys are an error here, and every property is written back out (nulls included). */
    private val strict = Json { ignoreUnknownKeys = false; encodeDefaults = true; explicitNulls = true }

    /** Every value the server sent must come back out of the decoded model unchanged (numbers compared as numbers). */
    private fun assertCarries(server: JsonElement, client: JsonElement?, path: String) {
        when (server) {
            is JsonObject -> {
                if (client !is JsonObject) return fail("$path: the server sends an object, the model has ${client?.javaClass?.simpleName}")
                for ((key, value) in server) assertCarries(value, client[key], "$path.$key")
            }
            is JsonArray -> {
                if (client !is JsonArray) return fail("$path: the server sends a list, the model has ${client?.javaClass?.simpleName}")
                assertEquals("$path: length", server.size, client.size)
                server.forEachIndexed { i, value -> assertCarries(value, client[i], "$path[$i]") }
            }
            is JsonNull -> assertTrue("$path: the server sends null, the model has $client", client == null || client is JsonNull)
            is JsonPrimitive -> {
                if (client !is JsonPrimitive || client is JsonNull) return fail("$path: the server sends $server, the model has $client")
                val n = server.doubleOrNull
                if (!server.isString && n != null) assertEquals(path, n, client.doubleOrNull ?: Double.NaN, 0.0)
                else assertEquals(path, server.content, client.content)
                assertEquals("$path: string or not", server.isString, client.isString)
            }
        }
    }

    private fun <T> assertExact(name: String, serializer: KSerializer<T>): T {
        val server = tree(name)
        // Strict: a key the model does not have fails the decode.
        val decoded = strict.decodeFromJsonElement(serializer, server)
        assertCarries(server, strict.encodeToJsonElement(serializer, decoded), name)
        // And the app's own Json reads the same thing.
        assertEquals(decoded, SoundBucketJson.decodeFromString(serializer, fixture(name)))
        return decoded
    }

    @Test
    fun theListResponseDecodesFieldForField() {
        val all = assertExact("sermons-list", SermonsResponse.serializer())
        assertEquals(6, all.total)
        assertEquals(6, all.items.size)
        assertEquals(2, all.facets.preachers.size)
        assertEquals("Romans", all.facets.series.single().name)
        assertEquals(all.facets.preachers.first { it.name == "Pastor Example" }.id, all.facets.series.single().preacherId)
        val loose = all.items.single { it.title == "Loose message" }
        assertNull(loose.preacher)
        assertNull(loose.series)
        assertNull(loose.preachedOn)
        assertNull(loose.progress)
        assertEquals(2.0, all.items.single { it.title == "Peace" }.series?.position)

        val withProgress = assertExact("sermons-list-progress", SermonsResponse.serializer())
        val hope = withProgress.items.single { it.title == "Hope" }
        assertEquals(SermonProgress(120_000, 600_000, played = false, updatedAt = hope.progress!!.updatedAt), hope.progress)
        assertTrue(withProgress.items.single { it.title == "Peace" }.progress!!.played)

        val filtered = assertExact("sermons-list-filtered", SermonsResponse.serializer())
        assertEquals(setOf("Grace", "Peace"), filtered.items.map { it.title }.toSet())
    }

    @Test
    fun theDetailThePlayedAnswersAndTheStreamDecodeFieldForField() {
        val d = assertExact("sermon-detail", SermonDetail.serializer())
        assertTrue(d.canDownload)
        val file = d.files.single()
        assertEquals("/api/items/${d.id}/files/${file.id}/download", file.downloadPath)
        assertEquals(600_000L, file.durationMs)
        assertEquals(123_000L, d.progress?.positionMs)
        assertEquals("1985-03-10", d.preachedOn)

        val played = assertExact("sermon-played", SermonProgress.serializer())
        assertTrue(played.played)
        assertEquals(played.durationMs, played.positionMs)
        val unplayed = assertExact("sermon-unplayed", SermonProgress.serializer())
        assertFalse(unplayed.played)
        assertEquals(0L, unplayed.positionMs)

        // The shared stream route answers the book shape for a sermon id.
        val stream = assertExact("sermon-stream", ItemStreamResponse.serializer())
        assertEquals(1, stream.files.size)
    }

    @Test
    fun homeDecodesTheSermonInContinueListeningAndInACustomizedRow() {
        for (name in listOf("home-default", "home-custom")) {
            val server = tree(name).jsonObject
            val home = SoundBucketJson.decodeFromString(HomeResponse.serializer(), fixture(name))
            // Nothing the server sent is skipped by the lenient list decoding.
            assertEquals(name, server.getValue("continueListening").jsonArray.size, home.continueListening.size)
            val sermon = home.continueListening.filterIsInstance<SermonSummary>().single()
            val sent = server.getValue("continueListening").jsonArray.map { it.jsonObject }
                .single { it.getValue("kind").jsonPrimitive.content == "sermon" }
            assertCarries(JsonObject(sent - "kind"), strict.encodeToJsonElement(SermonSummary.serializer(), sermon), "$name.continueListening")
            assertEquals("Pastor Example", sermon.preacher?.name)
            assertEquals(120_000L, sermon.progress?.positionMs)
            assertEquals(1, home.continueListening.filterIsInstance<ItemSummary>().size)

            val rows = checkNotNull(home.rows)
            val sentRows = server.getValue("rows").jsonArray
            assertEquals(sentRows.size, rows.size)
            sentRows.forEachIndexed { i, row ->
                assertEquals("$name row $i", row.jsonObject.getValue("items").jsonArray.size, rows[i].items.size)
            }
            val card = rows.single { it.kind == "continue" }.items.single { it.type == "sermon" }
            assertEquals(sermon.id, card.id)
            assertEquals(sermon.title, card.title)
            assertEquals("Pastor Example", card.subtitle)
            assertEquals(120_000L, card.progress?.positionMsOrZero)
            assertEquals(600_000L, card.progress?.durationMsOrZero)
            assertEquals(false, card.progress?.done)
        }
    }

    // --- the same responses through the repositories ---

    @Test
    fun theRealListFillsTheSermonsCacheInTheServersOrder() = runBlocking {
        routes["/api/sermons"] = { json(fixture("sermons-list")) }
        val r = sermons()
        assertEquals(RefreshResult.Ok(true), r.refreshList(SermonListQuery()))
        val server = SoundBucketJson.decodeFromString(SermonsResponse.serializer(), fixture("sermons-list"))
        val local = r.observeList(SermonListQuery()).first()
        // Dated sermons keep the server's order; the undated tail is the same set.
        assertEquals(server.items.take(4).map { it.title }, local.take(4).map { it.title })
        assertEquals(server.items.map { it.id }.toSet(), local.map { it.id }.toSet())
        assertEquals(server.items.associate { it.id to it.copy(coverUrl = null) }, local.associate { it.id to it.copy(coverUrl = null) })
        assertEquals(server.facets, r.observeFacets(null).first())
        assertEquals(PageInfo(6, 6), r.observePaging(SermonListQuery()).first())
        // Listing sermons never writes a book row.
        assertTrue(books().observeList(BookListQuery()).first().isEmpty())
        assertNull(db.bookDao().getById(server.items.first().id))
    }

    @Test
    fun theRealHomeKeepsTheSermonCardThroughTheStoredCopy() = runBlocking {
        routes["/api/home"] = { json(fixture("home-custom")) }
        val b = books()
        assertTrue(b.refreshHome(force = true).isSuccess)
        val home = checkNotNull(b.observeHome().first())
        val sermon = home.continueListening.filterIsInstance<SermonSummary>().single()
        assertEquals("Faith", sermon.title)
        assertEquals("Pastor Example", sermon.preacher?.name)
        assertEquals(120_000L, sermon.progress?.positionMs)
        // The card's progress is in the shared progress table, where the player resumes from.
        assertEquals(120_000L, db.progressDao().get(ProgressTargetType.BOOK, sermon.id)?.positionMs)
        // It did not become a book anywhere.
        assertNull(db.bookDao().getById(sermon.id))
        assertTrue(b.observeList(BookListQuery()).first().none { it.id == sermon.id })
        val row = checkNotNull(home.rows).single { it.id == "c" }
        assertEquals(listOf("sermon", "book"), row.items.map { it.type })
        assertEquals(listOf("book"), checkNotNull(home.rows).single { it.id == "cb" }.items.map { it.type })
    }

    // --- play and download, now that /api/items/:id is 404 for a sermon ---

    /**
     * The calls `RepositorySpokenSource.book(id)` makes (core/player/SpokenSource.kt): `refreshBookOrSermon`, then
     * `books.observeDetail(id)` with `hasDetail`. `PlaybackEngine.playBook` needs a non-null detail with files and
     * resumes from its progress.
     */
    @Test
    fun aSermonNobodyCachedPlaysAndResumesThroughTheBookMachinery() = runBlocking {
        val detail = SoundBucketJson.decodeFromString(SermonDetail.serializer(), fixture("sermon-detail"))
        val id = detail.id
        routes["/api/sermons/$id"] = { json(fixture("sermon-detail")) }
        // `/api/items/<sermon id>` is the server's real answer for a sermon: 404.
        routes["/api/items/$id"] = { error(404, "not_found") }
        val b = books()
        val s = sermons()
        assertFalse(s.isSermon(id))

        assertTrue(refreshBookOrSermon(b, s, id, force = false).isSuccess)
        val item = checkNotNull(b.observeDetail(id).first()?.takeIf { it.hasDetail }?.item) { "the player got no detail" }
        assertEquals(detail.files.map { it.id }, item.files.map { it.id })
        assertEquals(600_000L, item.files.single().durationMs)
        assertEquals(600_000L, item.durationMs)
        assertEquals("Faith", item.title)
        assertEquals(listOf("Pastor Example"), item.authors.map { it.name })
        // Resume: the position the server holds.
        assertEquals(123_000L, item.progress?.positionMs)
        assertEquals(false, item.progress?.isFinished)
        assertEquals(1, requestsTo("/api/items/$id").size)
        assertEquals(1, requestsTo("/api/sermons/$id").size)

        // The second play goes straight to the sermon route (the id is known now) and never asks the book route again.
        assertTrue(s.isSermon(id))
        time.advance(Ttl.DETAIL_MS + 1)
        assertTrue(refreshBookOrSermon(b, s, id, force = false).isSuccess)
        assertEquals(1, requestsTo("/api/items/$id").size)
        assertEquals(2, requestsTo("/api/sermons/$id").size)

        // With no connection the cached rows still play.
        server.shutdown()
        time.advance(Ttl.DETAIL_MS + 1)
        refreshBookOrSermon(b, s, id, force = false)
        assertNotNull(b.observeDetail(id).first()?.takeIf { it.hasDetail }?.item)
    }

    /**
     * What `RoomDownloadSources.book(id)` reads after `RepositorySourceRefresher.book(id)` (= `refreshBookOrSermon` with
     * force): the book row with `detailFetchedAt`, `canDownload`, and the files with their download paths.
     */
    @Test
    fun aSermonDownloadPlansFromTheSermonRoute() = runBlocking {
        val detail = SoundBucketJson.decodeFromString(SermonDetail.serializer(), fixture("sermon-detail"))
        val id = detail.id
        routes["/api/sermons/$id"] = { json(fixture("sermon-detail")) }
        routes["/api/items/$id"] = { error(404, "not_found") }
        val refreshed = refreshBookOrSermon(books(), sermons(), id, force = true)
        assertFalse("a 404 here would mark the download Gone", refreshed is RefreshResult.Error && refreshed.status == 404)
        val row = checkNotNull(db.bookDao().getById(id))
        assertNotNull(row.detailFetchedAt)
        assertEquals(true, row.canDownload)
        val file = db.bookDao().getFiles(id).single()
        assertEquals(detail.files.single().downloadPath, file.downloadPath)
        assertEquals(100L, file.size)
        // The row the downloads read is not a book to the Books list, once the app knows the library is a sermons one.
        db.libraryDao().upsertAll(listOf(LibraryEntity(detail.libraryId, "Messages", "book", "member", canDownload = true, bookLayout = "sermons")))
        assertTrue(books().observeList(BookListQuery()).first().isEmpty())
    }

    @Test
    fun markPlayedStoresTheRealAnswerAndWorksOfflineThroughTheOutbox() = runBlocking {
        val detail = SoundBucketJson.decodeFromString(SermonDetail.serializer(), fixture("sermon-detail"))
        val id = detail.id
        routes["/api/sermons/$id"] = { json(fixture("sermon-detail")) }
        routes["/api/sermons/$id/played"] = { json(fixture("sermon-played")) }
        // The phone's clock is the present, after the moment the captured answers were stamped.
        time.now = 1_900_000_000_000
        val s = sermons()
        s.refreshDetail(id)
        assertTrue(s.setPlayed(id, true).isSuccess)
        val row = checkNotNull(db.progressDao().get(ProgressTargetType.BOOK, id))
        assertTrue(row.isFinished)
        assertEquals(600_000L, row.positionMs)
        assertTrue(s.observeDetail(id).first()!!.sermon.progress!!.played)
        assertEquals("""{"played":true}""", requestsTo("/api/sermons/$id/played").single().body.readUtf8())

        // No connection: the same tap still changes the phone and is queued for the next sync.
        server.shutdown()
        val before = db.outboxDao().count()
        assertTrue(s.setPlayed(id, false).isSuccess)
        val cleared = checkNotNull(db.progressDao().get(ProgressTargetType.BOOK, id))
        assertFalse(cleared.isFinished)
        assertEquals(0L, cleared.positionMs)
        assertFalse(s.observeDetail(id).first()!!.sermon.progress!!.played)
        assertEquals(before + 1, db.outboxDao().count())
    }

    // --- stale rows ---

    /**
     * A sermon the server no longer has must leave the main list when page one comes back without it, even when
     * another query the member once ran (a search, a filter chip) had listed it. Those other queries are only
     * refreshed when the member runs them again, so a row they keep alive is a ghost in the main list for good:
     * it opens to "not found".
     */
    @Test
    fun aSermonTheServerDroppedLeavesTheMainListEvenIfAnOldSearchListedIt() = runBlocking {
        fun body(ids: List<String>) = """{"items":[${ids.joinToString(",") { sermonJson(it) }}],"total":${ids.size},"facets":{"preachers":[],"series":[]}}"""
        var all = listOf("a", "b")
        routes["/api/sermons"] = { req -> json(body(if (req.requestUrl!!.queryParameter("q") != null) listOf("a") else all)) }
        val r = sermons()
        val main = SermonListQuery()
        r.refreshList(main)
        r.refreshList(main.copy(query = "faith"))
        assertEquals(setOf("a", "b"), r.observeList(main).first().map { it.id }.toSet())

        // The sermon is removed on the server (deleted, or regrouped under a new id by a layout change).
        all = listOf("b")
        assertEquals(RefreshResult.Ok(true), r.refreshList(main, force = true))
        assertEquals(listOf("b"), r.observeList(main).first().map { it.id })
    }

    @Test
    fun aFirstPageRefreshPrunesButKeepsADownloadedSermon() = runBlocking {
        fun body(ids: List<String>) = """{"items":[${ids.joinToString(",") { sermonJson(it) }}],"total":${ids.size},"facets":{"preachers":[],"series":[]}}"""
        var all = listOf("a", "b", "c")
        routes["/api/sermons"] = { json(body(all)) }
        val r = sermons()
        r.refreshList(SermonListQuery())
        db.downloadDao().upsert(DownloadEntity("book:c", "book", "c", "c", state = DownloadState.COMPLETE, addedAt = 1))
        all = listOf("a")
        r.refreshList(SermonListQuery(), force = true)
        assertEquals(setOf("a", "c"), r.observeList(SermonListQuery()).first().map { it.id }.toSet())
        assertNull(db.sermonDao().getById("b"))
    }

    // --- sermons never show as books ---

    /**
     * The Books cache holds a playback copy of every sermon that was opened, played or downloaded. Every query that
     * lists books has to leave those rows out by itself: the local search fallback is one of them.
     */
    @Test
    fun noBookQueryReturnsASermonsPlaybackRow() = runBlocking {
        val detail = SoundBucketJson.decodeFromString(SermonDetail.serializer(), fixture("sermon-detail"))
        routes["/api/sermons/${detail.id}"] = { json(fixture("sermon-detail")) }
        db.libraryDao().upsertAll(listOf(LibraryEntity(detail.libraryId, "Messages", "book", "member", canDownload = true, bookLayout = "sermons")))
        sermons().refreshDetail(detail.id)
        assertNotNull(db.bookDao().getById(detail.id))
        assertTrue(db.bookDao().observeList().first().isEmpty())
        val b = books()
        // Android Auto's book lists and voice search read these (core/player/auto/AutoLibrarySource.kt).
        assertTrue(b.observeList(BookListQuery()).first().isEmpty())
        assertTrue(b.observeList(BookListQuery(query = "Faith")).first().isEmpty())
        assertTrue(b.observeList(BookListQuery(query = "Pastor")).first().isEmpty())
        assertTrue(b.observeList(BookListQuery(pageSize = BookListQuery.SERIES_PAGE_SIZE)).first().isEmpty())
    }

    /**
     * The same copy when the phone does not know the library is a sermons one: the only thing that keeps it out of
     * Books is the `libraries.bookLayout` row. A sermon reached before `/api/me` was stored with the layout (or from a
     * library the cached `/api/me` does not list yet) is then a book in the Books list.
     */
    @Test
    fun aSermonsPlaybackRowIsNotABookEvenWhenTheLibraryRowIsMissing() = runBlocking {
        val detail = SoundBucketJson.decodeFromString(SermonDetail.serializer(), fixture("sermon-detail"))
        routes["/api/sermons/${detail.id}"] = { json(fixture("sermon-detail")) }
        sermons().refreshDetail(detail.id)
        assertEquals(emptyList<String>(), books().observeList(BookListQuery()).first().map { it.title })
    }

    /**
     * A Home "Jump back in" tile, a pin or a Downloads row opens `BookDetail(id)`. `BookRoute` (app/books/BooksNav.kt)
     * sends it to the sermon screen only when `isSermon(id)` is true, which reads the phone's own `sermons` table; the
     * book screen then calls `books.refreshDetail(id)`. For a sermon this phone has not listed yet (first launch after
     * the upgrade, a sermon started on the web, a sermon beyond the first page) that is the server's 404, shown as
     * "Book not found". The check has to work for a sermon the phone has not cached.
     */
    @Test
    fun aBookRouteForASermonThisPhoneHasNotListedStillFindsTheSermon() = runBlocking {
        val shortcuts = tree("home-shortcuts").jsonObject.getValue("shortcuts").jsonArray.map { it.jsonObject }
        val detail = SoundBucketJson.decodeFromString(SermonDetail.serializer(), fixture("sermon-detail"))
        val id = detail.id
        routes["/api/sermons/$id"] = { json(fixture("sermon-detail")) }
        routes["/api/items/$id"] = { error(404, "not_found") }
        val b = books()
        val s = sermons()
        // What the app does today, step for step.
        val knownSermon = s.isSermon(id)
        val bookScreen = if (knownSermon) null else b.refreshDetail(id, force = false)
        val notFound = bookScreen is RefreshResult.Error && bookScreen.status == 404
        assertFalse(
            "BookDetail(<sermon id>) ends in Book not found: isSermon=$knownSermon, books.refreshDetail=$bookScreen " +
                "(the server sends such tiles: ${shortcuts.map { it.getValue("kind") }})",
            notFound,
        )
    }

    private fun sermonJson(id: String) =
        """{"id":"$id","libraryId":"lib-s","title":"Sermon $id","preacher":{"id":"p1","name":"Pastor Example"},"series":null,""" +
            """"preachedOn":"2001-05-06","durationMs":2520000,"coverUrl":null,"coverHash":null,"progress":null,"addedAt":100}"""
}
