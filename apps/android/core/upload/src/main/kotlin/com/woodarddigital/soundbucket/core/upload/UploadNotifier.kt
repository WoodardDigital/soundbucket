package com.woodarddigital.soundbucket.core.upload

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.work.ForegroundInfo
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton

/**
 * The upload notifications: one ongoing, silent, low-importance entry per running upload session (foreground service
 * type `dataSync`). Each session has its own id ([notificationId]), so one upload finishing never removes another's.
 */
@Singleton
class UploadNotifier @Inject constructor(@ApplicationContext private val context: Context) {
    private val manager get() = context.getSystemService(NotificationManager::class.java)

    fun foregroundInfo(sessionId: String, state: UploadRunState?): ForegroundInfo {
        val notification = build(state, ongoing = true)
        val id = notificationId(sessionId)
        return if (Build.VERSION.SDK_INT >= 29) {
            ForegroundInfo(id, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            ForegroundInfo(id, notification)
        }
    }

    fun update(sessionId: String, state: UploadRunState?) {
        manager?.notify(notificationId(sessionId), build(state, ongoing = true))
    }

    /** Drops this session's ongoing entry; a finished or stuck upload is shown on the Upload screen, not as a notification. */
    fun finish(sessionId: String) {
        manager?.cancel(notificationId(sessionId))
    }

    private fun build(state: UploadRunState?, ongoing: Boolean) = run {
        ensureChannel()
        val percent = ((state?.fraction ?: 0f) * 100).toInt()
        NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setContentTitle(state?.label?.takeIf { it.isNotBlank() }?.let { "Uploading $it" } ?: "Uploading")
            .setContentText(
                when (state?.phase) {
                    RunPhase.Checking -> "Checking files"
                    RunPhase.Paused -> state.message ?: "Paused"
                    null, RunPhase.Waiting -> "Waiting to start"
                    else -> "$percent%"
                },
            )
            .setProgress(100, percent, state == null || state.totalBytes <= 0 || state.phase == RunPhase.Checking)
            .setOnlyAlertOnce(true)
            .setOngoing(ongoing)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .build()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < 26) return
        val m = manager ?: return
        if (m.getNotificationChannel(CHANNEL_ID) == null) {
            m.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Uploads", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "Progress of uploads you started"
                },
            )
        }
    }

    companion object {
        const val CHANNEL_ID = "uploads"
        private const val ID_BASE = 430_000
        private const val ID_SPAN = 10_000

        /** A stable id per session (String.hashCode is fixed by the JVM spec), in a range no other notification uses. */
        fun notificationId(sessionId: String): Int = ID_BASE + Math.floorMod(sessionId.hashCode(), ID_SPAN)
    }
}
