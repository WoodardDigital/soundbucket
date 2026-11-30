package com.woodarddigital.soundbucket.core.download

import com.woodarddigital.soundbucket.core.database.SoundBucketDatabase
import com.woodarddigital.soundbucket.core.database.dao.DownloadDao
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileState
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import java.io.File
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class DownloadEngineTest {
    @get:Rule val tmp = TemporaryFolder()
    private val server = MockWebServer()
    private lateinit var db: SoundBucketDatabase
    private lateinit var dao: DownloadDao
    private lateinit var engine: DownloadEngine
    private lateinit var manager: DownloadManager
    private val sync = CountingSync()
    private var prefetchFails = false
    private val sources = FakeSources()
    private val sleeps = mutableListOf<Long>()
    private val reports = mutableListOf<String>()
    private val prefetched = mutableListOf<com.woodarddigital.soundbucket.core.database.dao.CoverRef>()
    private var free = Long.MAX_VALUE / 2
    private val body = ByteArray(5_000) { (it % 200).toByte() }

    @Before fun setUp() {
        server.start()
        db = memoryDb()
        dao = db.downloadDao()
        val client = downloadClient(server, tmp.root)
        val settings = DownloadSettings(androidx.datastore.preferences.core.PreferenceDataStoreFactory.create { File(tmp.root, "d.preferences_pb") })
        val storage = DownloadStorage(File(tmp.root, "media"), { null }, settings) { free }
        engine = DownloadEngine(
            dao, FileDownloader(client), AudioPreparer(client), DownloadGate(), storage, sync,
            { target, code, _ -> reports += "$target:$code" }, FixedTime(), { ms -> sleeps += ms },
            CoverPrefetcher { if (prefetchFails) error("boom"); prefetched += it },
        )
        manager = DownloadManager(dao, sources, FakeScheduler(), storage, settings, FixedTime())
    }

    @After fun tearDown() {
        server.shutdown()
        db.close()
    }

    private fun ok() = MockResponse().setBody(Buffer().write(body)).setHeader("ETag", "\"v1\"")

    private fun start(plan: DownloadPlan): String {
        sources.plans[groupId(plan.kind, plan.targetId)] = PlanResult.Ok(plan)
        runBlocking { assertEquals(StartResult.Started, manager.start(plan.kind, plan.targetId)) }
        return groupId(plan.kind, plan.targetId)
    }

    private fun run(key: String, attempt: Int = 0) = runBlocking { engine.runFile(key, attempt) }

    @Test fun aFinishedFileCompletesItsGroupAndRequestsASync() = runBlocking {
        val id = start(trackPlan("album", "a1", "t1", size = body.size.toLong()))
        server.enqueue(ok())
        assertEquals(RunResult.Success, run("track:t1"))
        val file = dao.file("track:t1")!!
        assertEquals(DownloadFileState.DONE, file.state)
        assertEquals("\"v1\"", file.etag)
        assertArrayEquals(body, File(file.path).readBytes())
        assertEquals(DownloadState.COMPLETE, dao.get(id)!!.state)
        assertEquals(1, sync.requests)
        assertEquals(body.size.toLong(), dao.usedBytes())
    }

    @Test fun aGroupThatLandsPrefetchesItsCoversOnce() = runBlocking {
        start(trackPlan("album", "a1", "t1", "t2", size = body.size.toLong()))
        server.enqueue(ok())
        server.enqueue(ok())
        run("track:t1")
        assertTrue("not complete yet, nothing to prefetch", prefetched.isEmpty())
        run("track:t2")
        assertEquals(1, prefetched.count { it.id == "a1" })
    }

    @Test fun aFailingPrefetchNeverFailsTheDownload() = runBlocking {
        prefetchFails = true
        start(trackPlan("album", "a1", "t1", size = body.size.toLong()))
        server.enqueue(ok())
        assertEquals(RunResult.Success, run("track:t1"))
        assertEquals(DownloadState.COMPLETE, dao.get("album:a1")!!.state)
    }

    @Test fun a429WaitsForRetryAfterThenSucceeds() = runBlocking {
        start(trackPlan("album", "a1", "t1", size = body.size.toLong()))
        server.enqueue(MockResponse().setResponseCode(429).setHeader("Retry-After", "2").setBody("""{"error":{"code":"too_many_downloads","message":"x"}}"""))
        server.enqueue(ok())
        assertEquals(RunResult.Success, run("track:t1"))
        assertEquals(listOf(2_000L), sleeps)
        assertEquals(2, server.requestCount)
    }

    @Test fun aLongRetryAfterHandsBackToWorkManagerInsteadOfWaiting() = runBlocking {
        start(trackPlan("album", "a1", "t1", size = body.size.toLong()))
        server.enqueue(MockResponse().setResponseCode(429).setHeader("Retry-After", "600"))
        assertEquals(RunResult.Retry, run("track:t1"))
        assertTrue(sleeps.isEmpty())
        assertEquals(DownloadFileState.QUEUED, dao.file("track:t1")!!.state)
    }

    @Test fun repeatedFailuresEndAsAnErrorTheUserCanRetry() = runBlocking {
        val id = start(trackPlan("album", "a1", "t1", size = body.size.toLong()))
        server.enqueue(MockResponse().setResponseCode(503))
        assertEquals(RunResult.Failure, run("track:t1", attempt = DownloadEngine.MAX_RUNS))
        val g = dao.get(id)!!
        assertEquals(DownloadState.ERROR, g.state)
        assertEquals(DownloadMessages.FAILED, g.error)
        assertEquals(listOf("track:server_error"), reports)
    }

    @Test fun a409MarksTheItemStale() = runBlocking {
        val id = start(trackPlan("album", "a1", "t1", size = body.size.toLong()))
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":{"code":"stale_item","message":"changed"}}"""))
        assertEquals(RunResult.Failure, run("track:t1"))
        val g = dao.get(id)!!
        assertTrue(g.stale)
        assertEquals(DownloadState.ERROR, g.state)
        assertEquals(DownloadMessages.STALE, g.error)
    }

    @Test fun a403SurfacesNicelyAndIsNotRetriedByTheEngine() = runBlocking {
        val id = start(trackPlan("album", "a1", "t1", size = body.size.toLong()))
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":{"code":"download_forbidden","message":"x"}}"""))
        assertEquals(RunResult.Failure, run("track:t1"))
        assertEquals(DownloadMessages.FORBIDDEN, dao.get(id)!!.error)
        assertEquals(1, server.requestCount)
    }

    @Test fun a404MarksTheItemGone() = runBlocking {
        val id = start(trackPlan("album", "a1", "t1", size = body.size.toLong()))
        server.enqueue(MockResponse().setResponseCode(404))
        run("track:t1")
        assertTrue(dao.get(id)!!.gone)
    }

    @Test fun aFullDiskFailsBeforeAnyRequest() = runBlocking {
        val id = start(trackPlan("album", "a1", "t1", size = body.size.toLong()))
        free = 10
        assertEquals(RunResult.Failure, run("track:t1"))
        assertEquals(0, server.requestCount)
        assertEquals(DownloadMessages.NO_SPACE, dao.get(id)!!.error)
        assertTrue(reports.isEmpty())
    }

    @Test fun aGroupWithTwoFilesCompletesOnlyAfterBoth() = runBlocking {
        val id = start(trackPlan("album", "a1", "t1", "t2", size = body.size.toLong()))
        server.enqueue(ok())
        run("track:t1")
        assertEquals(DownloadState.DOWNLOADING, dao.get(id)!!.state)
        assertEquals(0, sync.requests)
        server.enqueue(ok())
        run("track:t2")
        assertEquals(DownloadState.COMPLETE, dao.get(id)!!.state)
        assertEquals(1, sync.requests)
    }

    @Test fun aVideoEpisodeIsPreparedThenFetchedAsAudio() = runBlocking {
        val id = start(episodePlan("e1", size = body.size.toLong(), video = true))
        server.enqueue(MockResponse().setResponseCode(202).setBody("""{"state":"preparing","bytesDone":10}"""))
        assertEquals(RunResult.Retry, run("episode:e1"))
        assertEquals(DownloadState.PREPARING, dao.get(id)!!.state)
        assertEquals("Preparing audio", dao.get(id)!!.note)
        assertEquals("POST", server.takeRequest().method)

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"state":"ready","size":5000}"""))
        server.enqueue(ok())
        assertEquals(RunResult.Success, run("episode:e1", attempt = 1))
        server.takeRequest()
        assertEquals("/api/episodes/e1/fetch?dl=1&audio=1", server.takeRequest().path)
        assertEquals(DownloadState.COMPLETE, dao.get(id)!!.state)
    }

    @Test fun anAudioExtractionFailureEndsWithoutALoop() = runBlocking {
        val id = start(episodePlan("e1", size = body.size.toLong(), video = true))
        server.enqueue(MockResponse().setResponseCode(422).setBody("""{"error":{"code":"audio_extract_failed","message":"x","reason":"unsupported_audio_codec"}}"""))
        assertEquals(RunResult.Failure, run("episode:e1"))
        val g = dao.get(id)!!
        assertEquals(DownloadMessages.UNSUPPORTED, g.error)
        assertEquals(UNSUPPORTED_AUDIO_CODEC, g.errorCode)
        assertFalse(DownloadMessages.retryable(g.errorCode))
        assertEquals(1, server.requestCount)
    }

    @Test fun anEpisodeStillPreparingAfterManyRunsGivesUp() = runBlocking {
        val id = start(episodePlan("e1", size = body.size.toLong(), video = true))
        server.enqueue(MockResponse().setResponseCode(202).setBody("""{"state":"preparing"}"""))
        assertEquals(RunResult.Failure, run("episode:e1", attempt = DownloadEngine.MAX_PREPARE_RUNS))
        assertEquals(DownloadMessages.NOT_READY, dao.get(id)!!.error)
    }

    @Test fun anOrphanedFileIsDroppedWithoutARequest() = runBlocking {
        start(trackPlan("album", "a1", "t1", size = body.size.toLong()))
        dao.deleteGroup("album:a1")
        assertEquals(RunResult.Success, run("track:t1"))
        assertEquals(0, server.requestCount)
        assertEquals(null, dao.file("track:t1"))
    }

    @Test fun theGateAllowsTwoAtATime() = runBlocking {
        val gate = DownloadGate()
        val now = AtomicInteger()
        val peak = AtomicInteger()
        (1..5).map {
            async(kotlinx.coroutines.Dispatchers.Default) {
                gate.withSlot {
                    val n = now.incrementAndGet()
                    peak.updateAndGet { p -> maxOf(p, n) }
                    delay(30)
                    now.decrementAndGet()
                }
            }
        }.awaitAll()
        assertEquals(2, peak.get())
    }
}
