package com.woodarddigital.soundbucket.core.download

import android.content.Context
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import dagger.hilt.android.qualifiers.ApplicationContext
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Singleton

/** Queues and cancels the one worker per file. A seam so the manager's tests need no WorkManager. */
interface DownloadScheduler {
    /**
     * Queues the worker for [fileKey] as unique work (`dl:<fileKey>`). [replace] swaps an already queued request for a new
     * one (new constraints, a retry); otherwise a queued or running one is left alone.
     */
    fun enqueue(fileKey: String, userInitiated: Boolean, wifiOnly: Boolean, replace: Boolean = false)

    fun cancel(fileKey: String)

    fun cancelAll()
}

@Singleton
class WorkDownloadScheduler @Inject constructor(@ApplicationContext private val context: Context) : DownloadScheduler {
    override fun enqueue(fileKey: String, userInitiated: Boolean, wifiOnly: Boolean, replace: Boolean) {
        guard {
            WorkManager.getInstance(context).enqueueUniqueWork(
                uniqueName(fileKey),
                if (replace) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP,
                request(fileKey, userInitiated, wifiOnly),
            )
        }
    }

    override fun cancel(fileKey: String) {
        guard { WorkManager.getInstance(context).cancelUniqueWork(uniqueName(fileKey)) }
    }

    override fun cancelAll() {
        guard { WorkManager.getInstance(context).cancelAllWorkByTag(TAG) }
    }

    private inline fun guard(block: () -> Unit) {
        try {
            block()
        } catch (e: IllegalStateException) {
            // WorkManager is not initialised (a plain JVM test, very early start-up). The next trigger will queue it.
            Log.w("SoundBucketDownloads", "WorkManager unavailable: ${e.message}")
        }
    }

    companion object {
        const val TAG = "downloads"
        const val KEY_FILE = "fileKey"
        const val KEY_USER = "userInitiated"
        const val BACKOFF_SECONDS = 30L

        fun uniqueName(fileKey: String) = "dl:$fileKey"

        /**
         * Wi-Fi only (default) means UNMETERED; storage must not be low. A download the user started is expedited and runs
         * in the foreground (dataSync); where the expedited quota is used up it runs as ordinary work.
         */
        fun request(fileKey: String, userInitiated: Boolean, wifiOnly: Boolean): OneTimeWorkRequest =
            OneTimeWorkRequestBuilder<DownloadWorker>()
                .setConstraints(
                    Constraints.Builder()
                        .setRequiredNetworkType(if (wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
                        .setRequiresStorageNotLow(true)
                        .build(),
                )
                .setInputData(Data.Builder().putString(KEY_FILE, fileKey).putBoolean(KEY_USER, userInitiated).build())
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, BACKOFF_SECONDS, TimeUnit.SECONDS)
                .addTag(TAG)
                .apply { if (userInitiated) setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST) }
                .build()
    }
}
