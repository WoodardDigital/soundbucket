package com.woodarddigital.soundbucket.core.download

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.work.ForegroundInfo
import com.woodarddigital.soundbucket.core.database.dao.DownloadDao
import com.woodarddigital.soundbucket.core.database.entity.DownloadEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.flow.sample

/** What the one grouped notification says. */
data class DownloadSummary(val items: Int, val doneBytes: Long, val totalBytes: Long) {
    val percent: Int get() = if (totalBytes <= 0) 0 else ((doneBytes * 100) / totalBytes).toInt().coerceIn(0, 100)
    val text: String get() = if (items == 1) "Downloading 1 item" else "Downloading $items items"

    companion object {
        fun of(groups: List<DownloadEntity>): DownloadSummary {
            val active = groups.filter {
                it.state == DownloadState.QUEUED || it.state == DownloadState.DOWNLOADING || it.state == DownloadState.PREPARING
            }
            return DownloadSummary(active.size, active.sumOf { it.doneBytes }, active.sumOf { it.totalBytes })
        }
    }
}

/**
 * One notification for every download that is running ("Downloading 3 items", a progress bar). Workers share its id, so
 * however many run at once there is a single, ongoing notification, shown as a foreground service of type `dataSync`.
 */
@Singleton
class DownloadNotifier @Inject constructor(
    @ApplicationContext private val context: Context,
    private val dao: DownloadDao,
) {
    private val manager get() = context.getSystemService(NotificationManager::class.java)

    fun foregroundInfo(summary: DownloadSummary): ForegroundInfo {
        val notification = build(summary)
        return if (Build.VERSION.SDK_INT >= 29) {
            ForegroundInfo(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            ForegroundInfo(NOTIFICATION_ID, notification)
        }
    }

    /** Keeps the notification's progress current while the caller runs; cancel the caller to stop. At most one update a second. */
    suspend fun track() {
        @OptIn(FlowPreview::class)
        dao.observeAll().sample(UPDATE_MS).collect { groups ->
            manager?.notify(NOTIFICATION_ID, build(DownloadSummary.of(groups)))
        }
    }

    private fun build(summary: DownloadSummary) = run {
        ensureChannel()
        NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(summary.text)
            .setContentText(if (summary.totalBytes > 0) "${summary.percent}%" else "Waiting to start")
            .setProgress(100, summary.percent, summary.totalBytes <= 0)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .build()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < 26) return
        val m = manager ?: return
        if (m.getNotificationChannel(CHANNEL_ID) == null) {
            m.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Downloads", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "Progress of downloads you started"
                },
            )
        }
    }

    companion object {
        const val CHANNEL_ID = "downloads"
        const val NOTIFICATION_ID = 4201
        const val UPDATE_MS = 1_000L
    }
}
