package com.woodarddigital.soundbucket.core.data

import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SkipRepositoryTest : DataTestBase() {
    private fun repo() = RoomSkipRepository(skipApi, db.syncStateDao())

    private fun body(vararg segs: String, fileId: String = "f1") =
        """{"fileId":"$fileId","durationMs":600000,"segments":[${segs.joinToString(",")}]}"""

    private fun seg(id: String, action: String = "auto") =
        """{"id":"$id","startMs":1000,"endMs":2000,"category":"sponsor","source":"sponsorblock","confidence":0.9,"action":"$action"}"""

    private fun etagged(json: String, etag: String) = json(json).setHeader("ETag", etag)

    @Test
    fun segmentsAreStoredWithTheirEtagAndRevalidated() = runBlocking {
        var calls = 0
        routes["/api/episodes/e1/segments"] = { req ->
            calls++
            if (req.getHeader("If-None-Match") == "\"v1\"") MockResponse().setResponseCode(304) else etagged(body(seg("s1")), "\"v1\"")
        }
        val r = repo()
        assertNull(r.cachedSegments("e1"))
        assertEquals(RefreshResult.Ok(true), r.refreshSegments("e1"))
        val c = r.cachedSegments("e1")!!
        assertEquals("\"v1\"", c.etag)
        assertEquals("f1", c.fileId)
        assertEquals(listOf("s1"), c.segments.map { it.id })
        assertEquals("auto", c.segments.single().action)
        // Second time: If-None-Match goes up, a 304 keeps what is stored.
        assertEquals(RefreshResult.Ok(false), r.refreshSegments("e1"))
        assertEquals("\"v1\"", requests.last().getHeader("If-None-Match"))
        assertEquals(2, calls)
        assertEquals(listOf("s1"), r.observeSegments("e1").first()!!.segments.map { it.id })
    }

    @Test
    fun aChangedBodyReplacesTheStoredCopyAndKeepsTheDownloadRecord() = runBlocking {
        var v = 1
        routes["/api/episodes/e1/segments"] = { etagged(if (v == 1) body(seg("s1")) else body(seg("s1"), seg("s2", "button")), "\"v$v\"") }
        val r = repo()
        r.recordDownload("e1")
        assertEquals("f1", r.cachedSegments("e1")!!.downloadedFileId)
        v = 2
        r.refreshSegments("e1")
        val c = r.cachedSegments("e1")!!
        assertEquals(listOf("s1", "s2"), c.segments.map { it.id })
        assertEquals("the copy the file was downloaded as", "f1", c.downloadedFileId)
        assertEquals(c.segments, c.usable(playingDownloaded = true))
    }

    @Test
    fun anEpisodeWithNoPreservedCopyStoresNothingUsable() = runBlocking {
        routes["/api/episodes/e1/segments"] = { etagged("""{"fileId":null,"durationMs":null,"segments":[]}""", "\"v0\"") }
        val r = repo()
        r.recordDownload("e1")
        val c = r.cachedSegments("e1")!!
        assertNull(c.fileId)
        assertTrue(c.usable(false).isEmpty())
        assertNull(c.downloadedFileId)
    }

    @Test
    fun offlineKeepsTheStoredSegments() = runBlocking {
        routes["/api/episodes/e1/segments"] = { etagged(body(seg("s1")), "\"v1\"") }
        val r = repo()
        r.refreshSegments("e1")
        server.shutdown()
        val res = r.refreshSegments("e1")
        assertTrue(res is RefreshResult.Offline)
        assertEquals(listOf("s1"), r.cachedSegments("e1")!!.segments.map { it.id })
    }

    @Test
    fun flaggingOffHidesTheSegmentAtOnceAndUndoFetchesItBack() = runBlocking {
        routes["/api/episodes/e1/segments"] = { etagged(body(seg("s1"), seg("s2")), "\"v1\"") }
        routes["/api/segments/s1/flag"] = { req ->
            json("""{"segmentId":"s1","kind":"${if (req.method == "POST") "report" else "off"}","suppressed":false}""")
        }
        val r = repo()
        r.refreshSegments("e1")
        val ok = r.flag("e1", "s1", "report", "not_an_ad")
        assertTrue(ok is Online.Ok)
        val post = requests.single { it.method == "POST" }
        assertEquals("""{"kind":"report","reason":"not_an_ad"}""", post.body.readUtf8())
        assertEquals(listOf("s2"), r.cachedSegments("e1")!!.segments.map { it.id })
        assertNull(r.cachedSegments("e1")!!.etag)
        // Undo: DELETE, then the segments come back from the server.
        assertTrue(r.unflagOff("e1", "s1") is Online.Ok)
        assertEquals(1, requests.count { it.method == "DELETE" })
        assertEquals(listOf("s1", "s2"), r.cachedSegments("e1")!!.segments.map { it.id })
    }

    @Test
    fun flagFailureLeavesTheStoredSegmentsAlone() = runBlocking {
        routes["/api/episodes/e1/segments"] = { etagged(body(seg("s1")), "\"v1\"") }
        routes["/api/segments/s1/flag"] = { error(404, "not_found") }
        val r = repo()
        r.refreshSegments("e1")
        val res = r.flag("e1", "s1", "off")
        assertTrue(res is Online.Failed)
        assertEquals(listOf("s1"), r.cachedSegments("e1")!!.segments.map { it.id })
    }

    @Test
    fun modesAreStoredAndAWriteSendsNullToClearACategory() = runBlocking {
        val prefs = """{"default":{"sponsor":"auto","selfpromo":"button","intro":"off","outro":"off"},"shows":{"show1":{"sponsor":"off"}}}"""
        routes["/api/skip-prefs"] = { json(prefs) }
        routes["/api/skip-prefs/default"] = { json(prefs) }
        routes["/api/skip-prefs/shows/show1"] = { req -> if (req.method == "DELETE") json(prefs.replace(""","shows":{"show1":{"sponsor":"off"}}""", ""","shows":{}""")) else json(prefs) }
        val r = repo()
        assertNull(r.observePrefs().first())
        assertEquals(RefreshResult.Ok(true), r.refreshPrefs())
        val p = r.observePrefs().first()!!
        assertEquals("auto", p.default["sponsor"])
        assertEquals("off", p.shows["show1"]!!["sponsor"])

        assertTrue(r.setDefault(mapOf("sponsor" to "button")) is Online.Ok)
        assertEquals("""{"sponsor":"button"}""", requests.last().body.readUtf8())
        assertEquals("PUT", requests.last().method)

        // null must be written out: it is how a category goes back to the built-in or the member's default.
        assertTrue(r.setShow("show1", mapOf("sponsor" to null, "intro" to "auto")) is Online.Ok)
        assertEquals("""{"sponsor":null,"intro":"auto"}""", requests.last().body.readUtf8())
        assertEquals("/api/skip-prefs/shows/show1", requests.last().requestUrl!!.encodedPath)

        assertTrue(r.clearShow("show1") is Online.Ok)
        assertEquals("DELETE", requests.last().method)
        assertTrue(r.observePrefs().first()!!.shows.isEmpty())
    }

    @Test
    fun aRefusedModeWriteIsReportedAndStoresNothing() = runBlocking {
        routes["/api/skip-prefs/default"] = { error(400, "invalid_request") }
        val r = repo()
        val res = r.setDefault(mapOf("sponsor" to "auto"))
        assertTrue(res is Online.Failed)
        assertNull(r.observePrefs().first())
    }
}
