package com.woodarddigital.soundbucket.core.download

import android.content.Context
import android.util.Log
import androidx.hilt.work.HiltWorker
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequest
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import dagger.hilt.android.qualifiers.ApplicationContext
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Singleton

/**
 * The one periodic job: every 12 hours with a 4 hour flex window, only on an unmetered network, with the battery not
 * low and (by setting, on by default) while charging. It exists only while there is a rule, so a phone with no rules has
 * no periodic work at all.
 */
@Singleton
class AutoDownloadScheduler @Inject constructor(
    @ApplicationContext private val context: Context,
    private val settings: DownloadSettings,
) {
    suspend fun reconcile(hasRules: Boolean) {
        try {
            val wm = WorkManager.getInstance(context)
            if (!hasRules) {
                wm.cancelUniqueWork(UNIQUE_NAME)
                return
            }
            // UPDATE keeps the schedule's phase when only the constraints changed.
            wm.enqueueUniquePeriodicWork(UNIQUE_NAME, ExistingPeriodicWorkPolicy.UPDATE, request(settings.current().chargingOnly))
        } catch (e: IllegalStateException) {
            Log.w("SoundBucketDownloads", "WorkManager unavailable: ${e.message}")
        }
    }

    companion object {
        const val UNIQUE_NAME = "auto-downloads"
        const val PERIOD_HOURS = 12L
        const val FLEX_HOURS = 4L

        fun request(chargingOnly: Boolean): PeriodicWorkRequest =
            PeriodicWorkRequestBuilder<AutoDownloadWorker>(PERIOD_HOURS, TimeUnit.HOURS, FLEX_HOURS, TimeUnit.HOURS)
                .setConstraints(
                    Constraints.Builder()
                        .setRequiredNetworkType(NetworkType.UNMETERED)
                        .setRequiresBatteryNotLow(true)
                        .setRequiresCharging(chargingOnly)
                        .build(),
                )
                .build()
    }
}

@HiltWorker
class AutoDownloadWorker @AssistedInject constructor(
    @Assisted context: Context,
    @Assisted params: WorkerParameters,
    private val auto: AutoDownloader,
) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = try {
        auto.run(requireUnmetered = false)
        // The same run does the cleanup: stray files and finished-but-missing copies.
        Result.success()
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (e: Exception) {
        // Nothing here is urgent; the next period tries again.
        Log.w("SoundBucketDownloads", "auto-download run failed: ${e.message}")
        Result.success()
    }
}
