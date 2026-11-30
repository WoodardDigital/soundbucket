package com.woodarddigital.soundbucket.core.data

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerFactory
import androidx.work.WorkerParameters
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.testing.WorkManagerTestInitHelper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SyncWorkerTest : SyncTestBase() {
    private val context: Context get() = ApplicationProvider.getApplicationContext()

    private fun worker(engine: SyncEngine, attempt: Int = 0): SyncWorker =
        TestListenableWorkerBuilder<SyncWorker>(context)
            .setRunAttemptCount(attempt)
            .setWorkerFactory(object : WorkerFactory() {
                override fun createWorker(c: Context, name: String, p: WorkerParameters): ListenableWorker =
                    SyncWorker(c, p, engine)
            })
            .build()

    @Test
    fun aSuccessfulRunFlushesAndPulls() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        routes["/api/sync"] = ::applyAll
        routes["/api/progress"] = { json("""{"progress":[]}""") }
        routes["/api/bookmarks"] = { json("""{"bookmarks":[]}""") }
        routes["/api/likes/ids"] = { json("""{"ids":[]}""") }
        assertEquals(ListenableWorker.Result.success(), worker(engine()).doWork())
        assertEquals(0, db.outboxDao().count())
    }

    @Test
    fun transientFailureRetriesAFewTimesThenEndsSuccessfully() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        routes["/api/sync"] = { error(503, "internal_error") }
        val e = engine()
        assertEquals(ListenableWorker.Result.retry(), worker(e, attempt = 0).doWork())
        e.resetBackoff()
        assertEquals(ListenableWorker.Result.retry(), worker(e, attempt = SyncWorker.MAX_RETRIES - 1).doWork())
        e.resetBackoff()
        assertEquals(ListenableWorker.Result.success(), worker(e, attempt = SyncWorker.MAX_RETRIES).doWork())
        assertEquals(1, db.outboxDao().count()) // nothing lost; the next trigger sends it
    }

    @Test
    fun signedOutRunDoesNothing() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        assertEquals(ListenableWorker.Result.success(), worker(engine(allowed = false)).doWork())
        assertEquals(0, requests.size)
    }

    @Test
    fun unauthorizedEndsWithoutRetry() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        routes["/api/sync"] = { error(401, "unauthorized") }
        assertEquals(ListenableWorker.Result.success(), worker(engine()).doWork())
    }

    @Test
    fun requestsAreOneUniqueWorkNamedSyncWithAConnectedConstraint() {
        WorkManagerTestInitHelper.initializeTestWorkManager(
            context,
            Configuration.Builder().setExecutor(SynchronousExecutor()).build(),
        )
        val scheduler = SyncScheduler(context)
        scheduler.request()
        scheduler.request()
        scheduler.request()
        val infos = WorkManager.getInstance(context).getWorkInfosForUniqueWork("sync").get()
        assertEquals(1, infos.size) // KEEP: repeated requests do not pile up
        assertEquals(WorkInfo.State.ENQUEUED, infos[0].state)
        assertEquals(NetworkType.CONNECTED, infos[0].constraints.requiredNetworkType)
        assertEquals("sync", SyncScheduler.UNIQUE_NAME)
    }

    @Test
    fun aRequestWithoutWorkManagerDoesNotCrash() {
        // WorkManager not initialised in this process state is tolerated (the next trigger retries).
        SyncScheduler(context).request()
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun debouncerRunsOnceAfterTheLastPoke() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        var runs = 0
        val d = Debouncer(CoroutineScope(dispatcher), 3_000) { runs++ }
        d.poke()
        advanceTimeBy(1_000); d.poke()
        advanceTimeBy(1_000); d.poke()
        advanceTimeBy(2_999); runCurrent()
        assertEquals(0, runs)
        advanceTimeBy(2); runCurrent()
        assertEquals(1, runs)
        d.poke(); advanceTimeBy(3_001); runCurrent()
        assertEquals(2, runs)
    }

    @Test
    fun cacheGateSingleFlightsConcurrentRefreshesOfOneKey() = runBlocking {
        val gate = cache()
        var calls = 0
        val results = (1..5).map {
            async {
                gate.refresh("k", Ttl.LIST_MS, force = false) {
                    calls++
                    delay(50)
                    null
                }
            }
        }.awaitAll()
        assertEquals(1, calls)
        assertEquals(1, results.count { it == RefreshResult.Ok(true) })
        assertTrue(results.count { it == RefreshResult.Ok(false) } == 4)
    }
}
