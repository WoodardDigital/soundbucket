package com.woodarddigital.soundbucket.core.download

import android.content.Context
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerFactory
import androidx.work.WorkerParameters
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import com.woodarddigital.soundbucket.core.database.SoundBucketDatabase
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import java.io.File
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** The real worker, run by WorkManager's test driver: it starts only once its constraints are met. */
@RunWith(RobolectricTestRunner::class)
class DownloadWorkerTest {
    @get:Rule val tmp = TemporaryFolder()
    private val server = MockWebServer()
    private lateinit var db: SoundBucketDatabase
    private lateinit var context: Context
    private val body = ByteArray(3_000) { (it % 100).toByte() }

    @Before fun setUp() {
        server.start()
        context = ApplicationProvider.getApplicationContext()
        db = memoryDb()
        val dao = db.downloadDao()
        val settings = DownloadSettings(PreferenceDataStoreFactory.create { File(tmp.root, "d.preferences_pb") })
        val client = downloadClient(server, tmp.root)
        val storage = DownloadStorage(File(tmp.root, "media"), { null }, settings) { Long.MAX_VALUE / 2 }
        val engine = DownloadEngine(
            dao, FileDownloader(client), AudioPreparer(client), DownloadGate(), storage, CountingSync(), { _, _, _ -> }, FixedTime(),
            { },
        )
        val notifier = DownloadNotifier(context, dao)
        WorkManagerTestInitHelper.initializeTestWorkManager(
            context,
            Configuration.Builder()
                .setExecutor(SynchronousExecutor()).setTaskExecutor(SynchronousExecutor())
                .setWorkerFactory(object : WorkerFactory() {
                    override fun createWorker(c: Context, name: String, params: WorkerParameters): ListenableWorker? =
                        if (name == DownloadWorker::class.java.name) DownloadWorker(c, params, engine, notifier, dao) else null
                })
                .build(),
        )
    }

    /** A CoroutineWorker finishes on its own dispatcher, so the test waits (bounded) for the end state. */
    private suspend fun awaitFinished(wm: WorkManager, id: java.util.UUID): WorkInfo.State =
        kotlinx.coroutines.withTimeout(10_000) {
            while (true) {
                val state = wm.getWorkInfoById(id).get()!!.state
                if (state.isFinished) return@withTimeout state
                kotlinx.coroutines.delay(20)
            }
            @Suppress("UNREACHABLE_CODE")
            WorkInfo.State.CANCELLED
        }

    @After fun tearDown() {
        server.shutdown()
        db.close()
    }

    @Test fun theWorkerWaitsForItsConstraintsThenDownloadsTheFile() = runBlocking {
        val dao = db.downloadDao()
        val sources = FakeSources().apply { plans["album:a1"] = PlanResult.Ok(trackPlan("album", "a1", "t1", size = body.size.toLong())) }
        val settings = DownloadSettings(PreferenceDataStoreFactory.create { File(tmp.root, "m.preferences_pb") })
        val manager = DownloadManager(
            dao, sources, WorkDownloadScheduler(context), DownloadStorage(File(tmp.root, "media"), { null }, settings) { Long.MAX_VALUE / 2 },
            settings, FixedTime(),
        )
        server.enqueue(MockResponse().setBody(Buffer().write(body)).setHeader("ETag", "\"w\""))
        assertEquals(StartResult.Started, manager.start("album", "a1"))

        val wm = WorkManager.getInstance(context)
        val info = wm.getWorkInfosForUniqueWork(WorkDownloadScheduler.uniqueName("track:t1")).get().single()
        // Wi-Fi only is on and the test device has no unmetered network: nothing has run
        assertEquals(WorkInfo.State.ENQUEUED, info.state)
        assertEquals(0, server.requestCount)

        WorkManagerTestInitHelper.getTestDriver(context)!!.setAllConstraintsMet(info.id)
        assertEquals(WorkInfo.State.SUCCEEDED, awaitFinished(wm, info.id))
        assertEquals(DownloadState.COMPLETE, dao.get("album:a1")!!.state)
        assertTrue(File(dao.file("track:t1")!!.path).readBytes().contentEquals(body))
    }

    @Test fun aTerminalFailureEndsTheWorkAsFailedAndRecordsTheError() = runBlocking {
        val dao = db.downloadDao()
        val sources = FakeSources().apply { plans["album:a1"] = PlanResult.Ok(trackPlan("album", "a1", "t1", size = body.size.toLong())) }
        val settings = DownloadSettings(PreferenceDataStoreFactory.create { File(tmp.root, "m.preferences_pb") })
        val manager = DownloadManager(
            dao, sources, WorkDownloadScheduler(context), DownloadStorage(File(tmp.root, "media"), { null }, settings) { Long.MAX_VALUE / 2 },
            settings, FixedTime(),
        )
        server.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":{"code":"download_forbidden","message":"x"}}"""))
        manager.start("album", "a1")
        val wm = WorkManager.getInstance(context)
        val id = wm.getWorkInfosForUniqueWork(WorkDownloadScheduler.uniqueName("track:t1")).get().single().id
        WorkManagerTestInitHelper.getTestDriver(context)!!.setAllConstraintsMet(id)
        assertEquals(WorkInfo.State.FAILED, awaitFinished(wm, id))
        assertEquals(DownloadMessages.FORBIDDEN, dao.get("album:a1")!!.error)
    }
}
