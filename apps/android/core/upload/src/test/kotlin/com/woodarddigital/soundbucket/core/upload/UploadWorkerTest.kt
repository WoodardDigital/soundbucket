package com.woodarddigital.soundbucket.core.upload

import android.app.NotificationManager
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.ListenableWorker
import androidx.work.WorkerFactory
import androidx.work.WorkerParameters
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.workDataOf
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.buildUploadsApi
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class UploadWorkerTest {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val notifications get() = context.getSystemService(NotificationManager::class.java)

    @Test
    fun twoSessionsHaveTheirOwnNotificationAndFinishingOneLeavesTheOther() {
        val notifier = UploadNotifier(context)
        val a = UploadNotifier.notificationId("session-a")
        val b = UploadNotifier.notificationId("session-b")
        assertNotEquals(a, b)
        assertEquals(a, UploadNotifier.notificationId("session-a")) // stable across calls (and runs)
        assertNotEquals(4201, a) // not the downloads notification

        notifier.update("session-a", UploadRunState("session-a", "Album A", RunPhase.Sending, 100, 10))
        notifier.update("session-b", UploadRunState("session-b", "Album B", RunPhase.Sending, 100, 50))
        assertEquals(setOf(a, b), notifications.activeNotifications.map { it.id }.toSet())

        notifier.finish("session-a")
        assertEquals(listOf(b), notifications.activeNotifications.map { it.id })
        assertEquals(b, notifier.foregroundInfo("session-b", null).notificationId)
    }

    /** A manifest store that fails the way an unexpected API error would reach the worker. */
    private class ThrowingStore : UploadManifestStore {
        override fun save(manifest: UploadManifest) = Unit
        override fun load(sessionId: String): UploadManifest? = throw ApiException(502, "internal_error", "boom")
        override fun delete(sessionId: String) = Unit
        override fun all(): List<UploadManifest> = emptyList()
    }

    @Test
    fun anUnexpectedApiErrorPausesTheUploadAndRetriesInsteadOfFailingWithTheScreenStuckOnSending() = runBlocking {
        val tracker = UploadTracker()
        tracker.put(UploadRunState("s1", "Music", RunPhase.Sending))
        val engine = UploadEngine(buildUploadsApi(OkHttpClient()), ContentUriSource(context), ThrowingStore(), tracker, sleep = {})
        val worker = TestListenableWorkerBuilder<UploadWorker>(context)
            .setInputData(workDataOf(WorkUploadScheduler.KEY_SESSION to "s1"))
            .setWorkerFactory(object : WorkerFactory() {
                override fun createWorker(c: Context, name: String, p: WorkerParameters): ListenableWorker =
                    UploadWorker(c, p, engine, UploadNotifier(c), tracker)
            })
            .build()
        val result = worker.doWork()
        assertEquals(ListenableWorker.Result.retry(), result)
        val state = tracker.states.value.getValue("s1")
        assertEquals(RunPhase.Paused, state.phase)
        assertTrue(state.message!!.isNotBlank())
    }
}
