package com.woodarddigital.soundbucket.core.upload

import com.woodarddigital.soundbucket.core.model.UploadFile
import com.woodarddigital.soundbucket.core.network.ErrorMappingInterceptor
import com.woodarddigital.soundbucket.core.network.SoundBucketJson
import com.woodarddigital.soundbucket.core.network.UploadsApi
import com.woodarddigital.soundbucket.core.network.buildUploadsApi
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import okhttp3.OkHttpClient
import okhttp3.RequestBody
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** In-memory file contents standing in for content URIs. */
private class MemorySource(val files: Map<String, ByteArray>) : UploadSource {
    override fun describe(uri: String): PickedFile? = files[uri]?.let { PickedFile(uri, uri.substringAfterLast('/'), it.size.toLong()) }
    override fun body(uri: String, offset: Long, length: Long, onBytes: (Long) -> Unit): RequestBody =
        SizedStreamBody(length, onBytes) { files.getValue(uri).inputStream().also { it.skip(offset) } }
}

class UploadEngineTest {
    @get:Rule val tmp = TemporaryFolder()
    private val server = MockWebServer()
    private lateinit var api: UploadsApi
    private lateinit var store: FileManifestStore
    private val tracker = UploadTracker()
    private val slept = mutableListOf<Long>()
    private val parts = mutableListOf<RecordedRequest>()
    private val partStatus = mutableMapOf<String, MutableList<Int>>()

    @Before fun setUp() {
        val client = OkHttpClient.Builder()
            .addInterceptor(ErrorMappingInterceptor(SoundBucketJson))
            .addInterceptor { chain ->
                val u = chain.request().url.newBuilder().scheme("http").host(server.hostName).port(server.port).build()
                chain.proceed(chain.request().newBuilder().url(u).build())
            }
            .build()
        api = buildUploadsApi(client)
        store = FileManifestStore(tmp.newFolder("manifests"))
        server.start()
    }

    @After fun tearDown() = server.shutdown()

    private fun file(id: String, size: Long, chunk: Long, status: String = "pending", received: List<Int>? = null) =
        UploadFile(id, "f$id.mp3", "audio", size, UploadRules.chunkCount(size, chunk), status, null, received)

    private fun sessionJson(status: String, chunk: Long, files: List<UploadFile>, scan: String? = null) =
        """{"upload":${SoundBucketJson.encodeToString(com.woodarddigital.soundbucket.core.model.UploadSession(
            "s1", "lib", status, chunk, files.sumOf { it.size }, 0, 0, 0, scan = scan, files = files))}}"""

    private fun json(code: Int, body: String) = MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body)

    /** [get] answers each `GET /api/uploads/s1`, in order, repeating the last. */
    private fun serve(gets: List<String>, putResponse: (RecordedRequest) -> MockResponse = { json(200, """{"part":1,"bytes":1}""") }, complete: String) {
        var g = 0
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.method == "GET" -> json(200, gets[minOf(g++, gets.size - 1)])
                request.method == "PUT" -> { parts += request; putResponse(request) }
                request.method == "POST" && request.path!!.endsWith("/complete") -> json(202, complete)
                else -> json(404, """{"error":{"code":"not_found","message":"x"}}""")
            }
        }
    }

    private fun engine() = UploadEngine(api, MemorySource(mapOf("content://a/fa" to ByteArray(250) { it.toByte() })), store, tracker, sleep = { slept += it })

    private fun manifest(vararg ids: String) = store.save(UploadManifest("s1", "lib", "Music", ids.map { ManifestFile(it, "f$it.mp3", 250, "content://a/f$it") }))

    @Test fun everyPartHasAnExactContentLengthAndIsNeverChunked() = runBlocking {
        manifest("a")
        val open = sessionJson("open", 100, listOf(file("a", 250, 100)))
        val done = sessionJson("complete", 100, listOf(file("a", 250, 100, "committed")), scan = "done")
        serve(listOf(open, done), complete = done)
        val out = engine().run("s1")
        assertTrue(out.toString(), out is UploadOutcome.Done)
        assertEquals(listOf("100", "100", "50"), parts.map { it.getHeader("Content-Length") })
        parts.forEach {
            assertNull(it.getHeader("Transfer-Encoding"))
            assertEquals("application/octet-stream", it.getHeader("Content-Type")?.substringBefore(';'))
        }
        assertEquals(listOf("/api/uploads/s1/files/a/parts/1", "/api/uploads/s1/files/a/parts/2", "/api/uploads/s1/files/a/parts/3"), parts.map { it.path })
        // The bytes are the right slice of the file: part 3 is bytes 200..249.
        assertEquals(ByteArray(50) { (200 + it).toByte() }.toList(), parts[2].body.readByteArray().toList())
        assertNull(store.load("s1")) // finished: the manifest is gone
    }

    @Test fun resumeSendsOnlyThePartsTheServerLacks() = runBlocking {
        manifest("a")
        val open = sessionJson("open", 100, listOf(file("a", 250, 100, "uploading", received = listOf(1, 3))))
        val done = sessionJson("complete", 100, listOf(file("a", 250, 100, "committed")), scan = "done")
        serve(listOf(open, done), complete = done)
        engine().run("s1")
        assertEquals(listOf("/api/uploads/s1/files/a/parts/2"), parts.map { it.path })
        assertEquals("100", parts.single().getHeader("Content-Length"))
    }

    @Test fun aServerHiccupIsRetriedWithBackoffThenTheUploadCompletes() = runBlocking {
        manifest("a")
        val open = sessionJson("open", 300, listOf(file("a", 250, 300)))
        val done = sessionJson("complete", 300, listOf(file("a", 250, 300, "committed")), scan = "done")
        var puts = 0
        serve(listOf(open, done), putResponse = { if (puts++ < 2) json(502, """{"error":{"code":"storage_error","message":"x"}}""") else json(200, """{"part":1,"bytes":250}""") }, complete = done)
        val out = engine().run("s1")
        assertTrue(out is UploadOutcome.Done)
        assertEquals(3, parts.size)
        assertEquals(listOf(1000L, 2000L), slept)
    }

    @Test fun aPartThatKeepsFailingPausesTheUploadForWorkManagerToRetry() = runBlocking {
        manifest("a")
        val open = sessionJson("open", 300, listOf(file("a", 250, 300)))
        serve(listOf(open), putResponse = { json(503, """{"error":{"code":"internal_error","message":"x"}}""") }, complete = open)
        val out = engine().run("s1")
        assertEquals(UploadOutcome.Retry, out)
        assertEquals(1 + UploadEngine.MAX_PART_RETRIES, parts.size)
        assertEquals(RunPhase.Paused, tracker.states.value.getValue("s1").phase)
        assertTrue(store.load("s1") != null) // kept for the retry
    }

    @Test fun aRefusedFileEndsThatFileAndLeavesTheRestForTheUser() = runBlocking {
        manifest("a")
        val open = sessionJson("open", 300, listOf(file("a", 250, 300)))
        serve(listOf(open), putResponse = { json(413, """{"error":{"code":"quota_exceeded","message":"x"}}""") }, complete = open)
        val out = engine().run("s1")
        assertTrue(out is UploadOutcome.Incomplete)
        assertEquals(1, parts.size)
        assertEquals(RunPhase.Problem, tracker.states.value.getValue("s1").phase)
    }

    @Test fun aFileThatChangedOnThePhoneIsNotSent() = runBlocking {
        store.save(UploadManifest("s1", "lib", "Music", listOf(ManifestFile("a", "fa.mp3", 250, "content://a/fa"))))
        val open = sessionJson("open", 300, listOf(file("a", 999, 300))) // the server expects 999 bytes
        serve(listOf(open), complete = open)
        val out = engine().run("s1")
        assertTrue(out is UploadOutcome.Incomplete)
        assertTrue(parts.isEmpty())
    }

    @Test fun matchingPickedFilesIsByNameAndSize() {
        val s = com.woodarddigital.soundbucket.core.model.UploadSession("s1", files = listOf(file("a", 250, 100), file("b", 10, 100, "committed")))
        val m = matchFiles(s, listOf(PickedFile("u1", "fa.mp3", 250), PickedFile("u2", "other.mp3", 5)))
        assertEquals(setOf("a"), m.matched.keys)
        assertEquals(listOf("other.mp3"), m.unmatched.map { it.name })
    }

    // ---- review fixes: refetch failure, unreadable sources, 429 and poll budgets ----

    private fun dispatch(answer: (RecordedRequest) -> MockResponse) {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.method == "PUT") parts += request
                return answer(request)
            }
        }
    }

    @Test fun aFailedSessionRefetchIsRetriedAgainstThePartsBudgetThenPausesInsteadOfEscaping() = runBlocking {
        manifest("a")
        val open = sessionJson("open", 300, listOf(file("a", 250, 300)))
        var gets = 0
        dispatch { r ->
            when (r.method) {
                "GET" -> if (gets++ == 0) json(200, open) else json(503, """{"error":{"code":"internal_error","message":"x"}}""")
                else -> json(409, """{"error":{"code":"part_out_of_order","message":"x"}}""")
            }
        }
        val out = engine().run("s1")
        assertEquals(UploadOutcome.Retry, out)
        assertEquals(1, parts.size)
        assertEquals(1 + 1 + UploadEngine.MAX_PART_RETRIES, gets) // the load, then the refetch and its retries
        assertEquals(RunPhase.Paused, tracker.states.value.getValue("s1").phase)
    }

    /** A source whose stream fails the way [fail] says, on open or after [goodBytes]. */
    private class BrokenSource(val size: Long, val goodBytes: Int, val fail: () -> Nothing) : UploadSource {
        override fun describe(uri: String) = PickedFile(uri, "fa.mp3", size)
        override fun body(uri: String, offset: Long, length: Long, onBytes: (Long) -> Unit): RequestBody =
            SizedStreamBody(length, onBytes) {
                if (goodBytes < 0) fail()
                object : java.io.InputStream() {
                    var given = 0
                    override fun read(): Int = if (given++ < goodBytes) 1 else fail()
                }
            }
    }

    private fun runWith(source: UploadSource): Pair<UploadOutcome, List<Throwable>> = runBlocking {
        manifest("a")
        val open = sessionJson("open", 300, listOf(file("a", 250, 300)))
        dispatch { r -> if (r.method == "GET") json(200, open) else json(200, """{"part":1,"bytes":250}""") }
        val crashes = java.util.concurrent.CopyOnWriteArrayList<Throwable>()
        val before = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { _, e -> crashes += e }
        try {
            val out = UploadEngine(api, source, store, tracker, sleep = { slept += it }).run("s1")
            Thread.sleep(200) // let OkHttp's dispatcher thread finish whatever it rethrows
            out to crashes.toList()
        } finally {
            Thread.setDefaultUncaughtExceptionHandler(before)
        }
    }

    private fun assertFileFailed(out: UploadOutcome, crashes: List<Throwable>) {
        assertTrue(crashes.toString(), crashes.isEmpty())
        assertTrue(out.toString(), out is UploadOutcome.Incomplete)
        assertEquals("The file couldn't be read. Choose it again.", (out as UploadOutcome.Incomplete).failed["a"])
        assertTrue("no waiting for a connection: $slept", slept.isEmpty())
        assertEquals(RunPhase.Problem, tracker.states.value.getValue("s1").phase)
    }

    @Test fun aFileThatCannotBeOpenedEndsThatFileWithoutRetrying() {
        val (out, crashes) = runWith(BrokenSource(250, -1) { throw java.io.FileNotFoundException("gone") })
        assertFileFailed(out, crashes)
    }

    @Test fun aFileThatFailsHalfwayEndsThatFile() {
        val (out, crashes) = runWith(BrokenSource(250, 100) { throw java.io.EOFException() })
        assertFileFailed(out, crashes)
    }

    @Test fun aRevokedGrantEndsThatFileAndDoesNotCrashTheProcess() {
        val (out, crashes) = runWith(BrokenSource(250, 10) { throw SecurityException("grant revoked") })
        assertFileFailed(out, crashes)
    }

    @Test fun aProviderErrorOnOpenEndsThatFileAndDoesNotCrashTheProcess() {
        val (out, crashes) = runWith(BrokenSource(250, -1) { throw IllegalStateException("provider died") })
        assertFileFailed(out, crashes)
    }

    @Test fun repeated429sPauseTheRunAfterABoundedNumberOfWaits() = runBlocking {
        manifest("a")
        val open = sessionJson("open", 300, listOf(file("a", 250, 300)))
        dispatch { r ->
            if (r.method == "GET") json(200, open)
            else json(429, """{"error":{"code":"rate_limited","message":"x"}}""").setHeader("Retry-After", "3600")
        }
        val out = engine().run("s1")
        assertEquals(UploadOutcome.Retry, out)
        assertEquals(1 + UploadEngine.MAX_WAITS, parts.size)
        assertEquals(List(UploadEngine.MAX_WAITS) { UploadEngine.MAX_WAIT_SEC * 1000L }, slept)
        assertEquals(RunPhase.Paused, tracker.states.value.getValue("s1").phase)
    }

    @Test fun theStatusPollBudgetIsKeptAcrossRuns() = runBlocking {
        store.save(UploadManifest("s1", "lib", "Music", listOf(ManifestFile("a", "fa.mp3", 250, "content://a/fa")), checkPolls = 57))
        val checking = sessionJson("completing", 300, listOf(file("a", 250, 300, "committed")), scan = "running")
        dispatch { json(200, checking) }
        val first = engine().run("s1")
        assertEquals(UploadOutcome.Failed("still_checking"), first)
        assertEquals(3, slept.size) // 57 + 3 = MAX_POLLS
        assertEquals(UploadEngine.MAX_POLLS, store.load("s1")!!.checkPolls)
        assertEquals(RunPhase.Problem, tracker.states.value.getValue("s1").phase)
        // A WorkManager retry (or an app restart) does not get a fresh 60.
        slept.clear()
        assertEquals(UploadOutcome.Failed("still_checking"), engine().run("s1"))
        assertTrue(slept.isEmpty())
    }

    @Test fun theWorkPolicyKeepsARunningWorkerAndReplacesAWaitingOne() {
        assertEquals(androidx.work.ExistingWorkPolicy.KEEP, uploadWorkPolicy(listOf(androidx.work.WorkInfo.State.RUNNING)))
        assertEquals(androidx.work.ExistingWorkPolicy.REPLACE, uploadWorkPolicy(listOf(androidx.work.WorkInfo.State.ENQUEUED)))
        assertEquals(androidx.work.ExistingWorkPolicy.REPLACE, uploadWorkPolicy(emptyList()))
    }
}
