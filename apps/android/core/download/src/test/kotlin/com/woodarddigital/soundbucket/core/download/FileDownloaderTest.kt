package com.woodarddigital.soundbucket.core.download

import java.io.File
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class FileDownloaderTest {
    @get:Rule val tmp = TemporaryFolder()
    private val server = MockWebServer()
    private lateinit var downloader: FileDownloader
    private lateinit var dest: File
    private val body = ByteArray(10_000) { (it % 251).toByte() }
    private val path = "/api/tracks/t1/download"

    @Before fun setUp() {
        server.start()
        downloader = FileDownloader(downloadClient(server, tmp.root))
        dest = File(tmp.root, "media/tracks/t1")
    }

    @After fun tearDown() = server.shutdown()

    private fun spec(etag: String? = null, size: Long = body.size.toLong()) = FileSpec(path, dest, size, etag)
    private fun part() = DownloadStorage.partOf(dest)
    private fun full() = MockResponse().setBody(Buffer().write(body)).setHeader("ETag", "\"e1\"")
    private fun run(spec: FileSpec, l: FetchListener = object : FetchListener {}) = runBlocking { downloader.download(spec, l) }

    @Test fun aFreshDownloadWritesTheWholeFileAndReportsTheEtag() {
        server.enqueue(full())
        var etag: String? = null
        val outcome = run(spec(), object : FetchListener {
            override suspend fun onEtag(etag2: String) { etag = etag2 }
        })
        assertEquals(FetchOutcome.Done(body.size.toLong(), "\"e1\""), outcome)
        assertEquals("\"e1\"", etag)
        assertArrayEquals(body, dest.readBytes())
        assertFalse(part().exists())
        val req = server.takeRequest()
        assertNull(req.getHeader("Range"))
        // the bearer goes to our own origin through the shared interceptor
        assertEquals("Bearer secret-token", req.getHeader("Authorization"))
    }

    @Test fun aPartFileResumesWithRangeAndIfRange() {
        part().parentFile!!.mkdirs()
        part().writeBytes(body.copyOfRange(0, 4_000))
        server.enqueue(
            MockResponse().setResponseCode(206).setBody(Buffer().write(body.copyOfRange(4_000, body.size)))
                .setHeader("Content-Range", "bytes 4000-9999/10000").setHeader("ETag", "\"e1\""),
        )
        val outcome = run(spec(etag = "\"e1\""))
        assertTrue(outcome is FetchOutcome.Done)
        assertArrayEquals(body, dest.readBytes())
        val req = server.takeRequest()
        assertEquals("bytes=4000-", req.getHeader("Range"))
        assertEquals("\"e1\"", req.getHeader("If-Range"))
    }

    @Test fun anIfRangeMismatchComesBackAs200AndRestartsFromZero() {
        part().parentFile!!.mkdirs()
        part().writeBytes(ByteArray(4_000) { 9 })
        // the file changed: the server ignores the Range and sends everything with the new validator
        server.enqueue(MockResponse().setBody(Buffer().write(body)).setHeader("ETag", "\"e2\""))
        val outcome = run(spec(etag = "\"old\""))
        assertEquals(FetchOutcome.Done(body.size.toLong(), "\"e2\""), outcome)
        assertArrayEquals(body, dest.readBytes())
        assertEquals("bytes=4000-", server.takeRequest().getHeader("Range"))
    }

    @Test fun aWrongContentRangeStartRestartsFromZero() {
        part().parentFile!!.mkdirs()
        part().writeBytes(ByteArray(4_000) { 9 })
        server.enqueue(
            MockResponse().setResponseCode(206).setBody(Buffer().write(body.copyOfRange(100, body.size)))
                .setHeader("Content-Range", "bytes 100-9999/10000"),
        )
        server.enqueue(full())
        assertTrue(run(spec(etag = "\"e1\"")) is FetchOutcome.Done)
        assertArrayEquals(body, dest.readBytes())
        assertEquals("bytes=4000-", server.takeRequest().getHeader("Range"))
        assertNull(server.takeRequest().getHeader("Range"))
    }

    @Test fun aPartWithNoStoredValidatorIsDiscardedNotSpliced() {
        part().parentFile!!.mkdirs()
        part().writeBytes(ByteArray(4_000) { 9 })
        server.enqueue(full())
        assertTrue(run(spec(etag = null)) is FetchOutcome.Done)
        assertNull(server.takeRequest().getHeader("Range"))
        assertArrayEquals(body, dest.readBytes())
    }

    @Test fun a416DeletesThePartAndStartsOver() {
        part().parentFile!!.mkdirs()
        part().writeBytes(ByteArray(4_000) { 9 })
        server.enqueue(MockResponse().setResponseCode(416).setHeader("Content-Range", "bytes */10000"))
        server.enqueue(full())
        assertTrue(run(spec(etag = "\"e1\"")) is FetchOutcome.Done)
        assertEquals("bytes=4000-", server.takeRequest().getHeader("Range"))
        assertNull(server.takeRequest().getHeader("Range"))
        assertArrayEquals(body, dest.readBytes())
    }

    @Test fun aCompletePartIsFinalisedWithoutARequest() {
        part().parentFile!!.mkdirs()
        part().writeBytes(body)
        assertTrue(run(spec(etag = "\"e1\"")) is FetchOutcome.Done)
        assertEquals(0, server.requestCount)
        assertArrayEquals(body, dest.readBytes())
    }

    @Test fun a429HonoursRetryAfter() {
        server.enqueue(
            MockResponse().setResponseCode(429).setHeader("Retry-After", "7")
                .setBody("""{"error":{"code":"too_many_downloads","message":"too many downloads in progress"}}"""),
        )
        assertEquals(FetchOutcome.Retry("too_many_downloads", 7), run(spec()))
        assertFalse(dest.exists())
    }

    @Test fun a409StaleItemIsStale() {
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":{"code":"stale_item","message":"changed"}}"""))
        assertEquals(FetchOutcome.Stale, run(spec()))
    }

    @Test fun a403DownloadForbiddenIsForbidden() {
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":{"code":"download_forbidden","message":"no"}}"""))
        assertEquals(FetchOutcome.Forbidden, run(spec()))
    }

    @Test fun anyOther403IsAFailureNotAForbidden() {
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":{"code":"forbidden","message":"no"}}"""))
        assertEquals(FetchOutcome.Failed("forbidden"), run(spec()))
    }

    @Test fun a404IsGoneAndA503IsRetryable() {
        server.enqueue(MockResponse().setResponseCode(404))
        assertEquals(FetchOutcome.Gone, run(spec()))
        server.enqueue(MockResponse().setResponseCode(503))
        assertEquals(FetchOutcome.Retry("server_error", null), run(spec()))
    }

    @Test fun aConnectionCutShortKeepsThePartAndRetries() {
        server.enqueue(full().setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY))
        val outcome = run(spec())
        assertTrue("was $outcome", outcome is FetchOutcome.Retry)
        assertFalse(dest.exists())
    }

    @Test fun moreBytesThanPromisedDeletesThePartAndFails() {
        server.enqueue(
            MockResponse().setResponseCode(206).setBody(Buffer().write(body)).setHeader("Content-Range", "bytes 0-9999/9000"),
        )
        // a 206 from 0 whose total is smaller than the body is a lie about the size
        assertEquals(FetchOutcome.Failed("mismatch", "The file did not match its size"), run(spec()))
        assertFalse(dest.exists())
        assertFalse(part().exists())
    }

    @Test fun contentRangeParsing() {
        assertEquals(FileDownloader.ContentRange(4000, 9999, 10000), FileDownloader.parseContentRange("bytes 4000-9999/10000"))
        assertEquals(FileDownloader.ContentRange(0, 9, null), FileDownloader.parseContentRange("bytes 0-9/*"))
        assertNull(FileDownloader.parseContentRange("bytes */10000"))
        assertNull(FileDownloader.parseContentRange(null))
    }
}
