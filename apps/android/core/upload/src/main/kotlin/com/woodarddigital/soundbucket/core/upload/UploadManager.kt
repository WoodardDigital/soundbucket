package com.woodarddigital.soundbucket.core.upload

import android.content.Context
import androidx.hilt.work.HiltWorker
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.woodarddigital.soundbucket.core.model.CreateUploadRequest
import com.woodarddigital.soundbucket.core.model.UploadFileInput
import com.woodarddigital.soundbucket.core.model.UploadHints
import com.woodarddigital.soundbucket.core.model.UploadSession
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.UploadsApi
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import dagger.hilt.android.qualifiers.ApplicationContext
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.sample
import kotlinx.coroutines.launch

/** Starts and stops the foreground worker for a session. Faked in tests. */
interface UploadScheduler {
    fun enqueue(sessionId: String)
    fun cancel(sessionId: String)
}

@Singleton
class WorkUploadScheduler @Inject constructor(@ApplicationContext private val context: Context) : UploadScheduler {
    override fun enqueue(sessionId: String) {
        val request = OneTimeWorkRequestBuilder<UploadWorker>()
            .setInputData(workDataOf(KEY_SESSION to sessionId))
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .build()
        val work = WorkManager.getInstance(context)
        val name = uniqueName(sessionId)
        // A worker that is sending parts right now keeps going (REPLACE would cancel it mid-part); one that is only
        // waiting out a retry delay is replaced, so "Carry on" starts at once. Decided off the caller's thread.
        val infos = work.getWorkInfosForUniqueWork(name)
        infos.addListener({
            val states = runCatching { infos.get().map { it.state } }.getOrDefault(emptyList())
            work.enqueueUniqueWork(name, uploadWorkPolicy(states), request)
        }, Runnable::run)
    }

    override fun cancel(sessionId: String) {
        WorkManager.getInstance(context).cancelUniqueWork(uniqueName(sessionId))
    }

    companion object {
        const val KEY_SESSION = "session"
        fun uniqueName(sessionId: String) = "upload:$sessionId"
    }
}

/** [ExistingWorkPolicy.KEEP] while a worker for the session is running, else [ExistingWorkPolicy.REPLACE]. */
fun uploadWorkPolicy(existing: List<WorkInfo.State>): ExistingWorkPolicy =
    if (WorkInfo.State.RUNNING in existing) ExistingWorkPolicy.KEEP else ExistingWorkPolicy.REPLACE

/**
 * The upload worker. A user-started upload runs in the foreground (type `dataSync`) with one progress notification, so it
 * survives the app going to the background. Transient trouble returns `retry()` (WorkManager backoff, no timer of ours).
 */
@HiltWorker
class UploadWorker @AssistedInject constructor(
    @Assisted context: Context,
    @Assisted params: WorkerParameters,
    private val engine: UploadEngine,
    private val notifier: UploadNotifier,
    private val tracker: UploadTracker,
) : CoroutineWorker(context, params) {
    private val sessionId: String? get() = inputData.getString(WorkUploadScheduler.KEY_SESSION)

    override suspend fun getForegroundInfo(): ForegroundInfo = notifier.foregroundInfo(sessionId.orEmpty(), null)

    @OptIn(FlowPreview::class)
    override suspend fun doWork(): Result {
        val id = sessionId ?: return Result.failure()
        // Android 12+ may refuse a foreground start from the background; the upload then carries on as background work.
        runCatching { setForeground(getForegroundInfo()) }
        return coroutineScope {
            val watcher = launch {
                tracker.states.sample(1_000).collect { notifier.update(id, it[id]) }
            }
            try {
                val outcome = try {
                    engine.run(id)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: ApiException) {
                    // A call the engine did not expect to fail: pause (the screen must not stay on "Sending") and retry.
                    tracker.update(id) { it.copy(phase = RunPhase.Paused, message = UploadEngine.pausedMessage(e)) }
                    UploadOutcome.Retry
                }
                when (outcome) {
                    UploadOutcome.Retry -> if (runAttemptCount >= MAX_RETRIES) Result.success() else Result.retry()
                    else -> Result.success()
                }
            } finally {
                watcher.cancel()
                notifier.finish(id)
            }
        }
    }

    companion object {
        const val MAX_RETRIES = 8
    }
}

/**
 * Creating, resuming and discarding uploads. The bytes are sent by [UploadWorker]; this only talks to the server about
 * sessions and keeps the manifest the worker reads.
 */
@Singleton
class UploadManager @Inject constructor(
    private val api: UploadsApi,
    private val scheduler: UploadScheduler,
    private val store: UploadManifestStore,
    private val tracker: UploadTracker,
) {
    /** `POST /api/uploads`, then the worker. [files] were checked with [UploadRules.validate]. */
    suspend fun start(libraryId: String, label: String, files: List<PickedFile>, hints: UploadHints?): UploadSession {
        val clean = hints?.takeIf { it != UploadHints() }
        val session = api.create(CreateUploadRequest(libraryId, files.map { UploadFileInput(it.name, it.size) }, clean)).upload
        val match = matchFiles(session.copy(files = session.files.map { it.copy(status = "pending") }), files)
        store.save(UploadManifest(session.id, libraryId, label, match.matched.map { (fileId, f) -> ManifestFile(fileId, f.name, f.size, f.uri) }))
        tracker.put(UploadRunState(session.id, label, totalBytes = session.declaredBytes))
        scheduler.enqueue(session.id)
        return session
    }

    fun hasManifest(sessionId: String): Boolean = store.load(sessionId) != null

    /** Carry on with a session whose files this phone still remembers. */
    fun resume(sessionId: String) {
        store.load(sessionId)?.let {
            // Asked by hand: the status checks after `complete` get a fresh budget.
            if (it.checkPolls != 0) store.save(it.copy(checkPolls = 0))
            tracker.put(UploadRunState(sessionId, it.label))
        }
        scheduler.enqueue(sessionId)
    }

    /** The person picked the files again: matched by name and size, as the web does. Returns what matched. */
    fun resumeWith(session: UploadSession, label: String, chosen: List<PickedFile>): ResumeMatch {
        val match = matchFiles(session, chosen)
        if (match.matched.isNotEmpty()) {
            store.save(
                UploadManifest(session.id, session.libraryId, label, match.matched.map { (fileId, f) -> ManifestFile(fileId, f.name, f.size, f.uri) }),
            )
            tracker.put(UploadRunState(session.id, label))
            scheduler.enqueue(session.id)
        }
        return match
    }

    /** `DELETE /api/uploads/:id` (idempotent) and forget it here. */
    suspend fun discard(sessionId: String) {
        scheduler.cancel(sessionId)
        try {
            api.abort(sessionId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            if (e.status != 404) throw e
        }
        store.delete(sessionId)
        tracker.clear(sessionId)
    }

    fun forget(sessionId: String) {
        store.delete(sessionId)
        tracker.clear(sessionId)
    }
}
