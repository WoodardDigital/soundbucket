package com.woodarddigital.soundbucket.core.download

import com.woodarddigital.soundbucket.core.database.entity.DownloadEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadState

enum class DlPhase { None, Queued, Preparing, Downloading, Paused, Complete, Error }

/** What a download button or note shows for one book, album, playlist, Liked songs or episode. */
data class DownloadStatus(
    val phase: DlPhase = DlPhase.None,
    val doneBytes: Long = 0,
    val totalBytes: Long = 0,
    val doneFiles: Int = 0,
    val fileCount: Int = 0,
    val error: String? = null,
    val retryable: Boolean = true,
    val stale: Boolean = false,
    val gone: Boolean = false,
    val skipped: Int = 0,
    val auto: Boolean = false,
) {
    val percent: Int get() = if (totalBytes <= 0) 0 else ((doneBytes * 100) / totalBytes).toInt().coerceIn(0, 100)
    val active: Boolean get() = phase == DlPhase.Queued || phase == DlPhase.Preparing || phase == DlPhase.Downloading
    val complete: Boolean get() = phase == DlPhase.Complete

    companion object {
        val None = DownloadStatus()
    }
}

fun DownloadEntity?.toStatus(): DownloadStatus {
    if (this == null) return DownloadStatus.None
    val phase = when (state) {
        DownloadState.QUEUED -> DlPhase.Queued
        DownloadState.PREPARING -> DlPhase.Preparing
        DownloadState.DOWNLOADING -> DlPhase.Downloading
        DownloadState.COMPLETE -> DlPhase.Complete
        DownloadState.PAUSED -> DlPhase.Paused
        else -> DlPhase.Error
    }
    return DownloadStatus(
        phase, doneBytes, totalBytes, doneFiles, fileCount, error, DownloadMessages.retryable(errorCode),
        stale, gone, skipped, auto,
    )
}
