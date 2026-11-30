package com.woodarddigital.soundbucket.core.download

import android.content.Context
import androidx.hilt.work.HiltWorker
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import com.woodarddigital.soundbucket.core.database.dao.DownloadDao
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

/**
 * One file. A download the user started runs in the foreground (type `dataSync`) with the shared notification; one an
 * auto-download rule started is ordinary background work with no notification.
 */
@HiltWorker
class DownloadWorker @AssistedInject constructor(
    @Assisted context: Context,
    @Assisted params: WorkerParameters,
    private val engine: DownloadEngine,
    private val notifier: DownloadNotifier,
    private val dao: DownloadDao,
) : CoroutineWorker(context, params) {

    /** Used by WorkManager to start an expedited request as a foreground service on Android 11 and older. */
    override suspend fun getForegroundInfo(): ForegroundInfo = notifier.foregroundInfo(DownloadSummary.of(dao.all()))

    override suspend fun doWork(): Result {
        val key = inputData.getString(WorkDownloadScheduler.KEY_FILE) ?: return Result.failure()
        val user = inputData.getBoolean(WorkDownloadScheduler.KEY_USER, false)
        if (user) {
            // Android 12+ may refuse a foreground start from the background (an expedited quota that ran out); the
            // download then simply continues as background work.
            runCatching { setForeground(getForegroundInfo()) }
        }
        return coroutineScope {
            val tracker = if (user) launch { notifier.track() } else null
            try {
                when (engine.runFile(key, runAttemptCount)) {
                    RunResult.Success -> Result.success()
                    RunResult.Retry -> Result.retry()
                    RunResult.Failure -> Result.failure()
                }
            } finally {
                tracker?.cancel()
            }
        }
    }
}
