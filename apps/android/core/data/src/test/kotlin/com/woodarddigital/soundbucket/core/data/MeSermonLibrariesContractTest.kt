package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.MeResponse
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * `GET /api/me` with a sermons, a book and a music library (`sermons-contract/me.json`, replaced by a real capture).
 * Asserts behaviour: the sermons library is a sermons library, Books leaves it out, and the cached row keeps that.
 */
class MeSermonLibrariesContractTest : SyncTestBase() {
    private val raw = checkNotNull(javaClass.classLoader?.getResource("sermons-contract/me.json")).readText()
    private val strict = Json { ignoreUnknownKeys = false }
    private val gate by lazy { cache() }
    private fun repo() = RoomMeRepository(authApi, requestsApi, db.libraryDao(), db.syncStateDao(), gate)

    @Test
    fun theCaptureDecodesStrictlyAndExactlyOneLibraryIsSermons() {
        val me = strict.decodeFromString(MeResponse.serializer(), raw)
        val sermons = me.libraries.filter { it.isSermons }
        assertEquals(1, sermons.size)
        assertTrue(me.libraries.any { it.kind == "book" && !it.isSermons })
        assertTrue(me.libraries.any { it.kind == "music" && !it.isSermons })
    }

    @Test
    fun sermonsLibraryStaysOutOfBooksThroughTheCache() = runBlocking {
        routes["/api/me"] = { json(raw) }
        val r = repo()
        r.refresh()
        val s = r.current()
        val expected = strict.decodeFromString(MeResponse.serializer(), raw).libraries
        assertEquals(expected.filter { it.isSermons }.map { it.id }, s.sermonLibraries.map { it.id })
        assertTrue(s.sermonLibraries.isNotEmpty())
        assertTrue(s.bookLibraries.none { it.isSermons })
        assertEquals(expected.filter { it.kind == "book" }.map { it.id }, s.bookLibraries.map { it.id })
        assertFalse(s.bookLibraries.any { it.id in s.sermonLibraries.map { l -> l.id } })
    }
}
