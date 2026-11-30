package com.woodarddigital.soundbucket.downloads

import com.woodarddigital.soundbucket.core.designsystem.formatBytes
import com.woodarddigital.soundbucket.core.designsystem.songCount
import com.woodarddigital.soundbucket.core.download.DlPhase
import com.woodarddigital.soundbucket.core.download.DownloadStatus

/** The wording of the download notes and blocks. Pure, so tests and screenshots share it with the screens. */
object DownloadText {
    const val IDLE = "Streams from the server · tap the download icon to keep it offline"
    const val DONE = "Downloaded to this phone"
    const val GONE = "No longer on the server"
    const val EMPTY_SCREEN = "Nothing is downloaded. Use the download icon on a book, album, playlist or episode to keep it on this phone."

    /** One line under an album, playlist or Liked songs header (`noun` is "album" or "playlist"). */
    fun note(s: DownloadStatus, noun: String, wifiOnly: Boolean = false): String = when {
        s.phase == DlPhase.None -> IDLE
        s.phase == DlPhase.Queued -> if (wifiOnly) "Waiting for Wi-Fi to download" else "Waiting to download"
        s.phase == DlPhase.Preparing -> "Preparing audio"
        s.phase == DlPhase.Downloading -> "Downloading · ${s.doneFiles} of ${songCount(s.fileCount)} · ${s.percent}%"
        s.phase == DlPhase.Paused -> "Paused · ${s.doneFiles} of ${songCount(s.fileCount)}"
        s.phase == DlPhase.Error -> s.error ?: "Download failed, tap to retry"
        s.gone -> GONE
        s.stale -> "${noun.replaceFirstChar { it.uppercase() }} changed. Update to match."
        s.skipped > 0 -> "$DONE · ${songCount(s.skipped)} can't be downloaded"
        else -> DONE
    }

    /** A book's block: the status text beside Cancel, or the size. */
    fun bookStatus(s: DownloadStatus): String = when (s.phase) {
        DlPhase.Queued -> "Waiting to download"
        DlPhase.Preparing -> "Preparing"
        DlPhase.Paused -> "Paused"
        DlPhase.Downloading -> "Downloading ${s.percent}% · ${formatBytes(s.doneBytes)} of ${formatBytes(s.totalBytes)}"
        DlPhase.Complete -> "Downloaded · ${formatBytes(s.totalBytes)} on this device"
        DlPhase.Error -> s.error ?: "Download failed, tap to retry"
        DlPhase.None -> ""
    }

    /** The Downloads screen's line for an active row. */
    fun activeMeta(s: DownloadStatus, wifiOnly: Boolean): String = when (s.phase) {
        DlPhase.Queued -> if (wifiOnly) "Waiting for Wi-Fi" else "Waiting to start"
        DlPhase.Preparing -> "Preparing audio"
        DlPhase.Paused -> "Paused · ${formatBytes(s.doneBytes)} of ${formatBytes(s.totalBytes)}"
        DlPhase.Error -> s.error ?: "Download failed, tap to retry"
        else -> if (s.fileCount > 1) "${s.doneFiles} of ${s.fileCount} files · ${formatBytes(s.doneBytes)} of ${formatBytes(s.totalBytes)}"
        else "${formatBytes(s.doneBytes)} of ${formatBytes(s.totalBytes)}"
    }
}

/** What removing a download of this kind deletes, for the confirm dialog. */
fun removeBody(kind: String): String = when (kind) {
    "album", "playlist", "liked" -> "Songs shared with another download stay until that is removed too."
    "episode" -> "The episode stays on the server. You can download it again later."
    else -> "The book stays on the server. You can download it again later."
}
