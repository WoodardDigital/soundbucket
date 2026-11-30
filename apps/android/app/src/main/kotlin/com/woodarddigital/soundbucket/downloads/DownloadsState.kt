package com.woodarddigital.soundbucket.downloads

import com.woodarddigital.soundbucket.core.database.entity.AutoRuleEntity
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleKind
import com.woodarddigital.soundbucket.core.database.entity.DownloadEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.core.designsystem.formatBytes
import com.woodarddigital.soundbucket.core.designsystem.songCount
import com.woodarddigital.soundbucket.core.download.DlPhase
import com.woodarddigital.soundbucket.core.download.DownloadStatus
import com.woodarddigital.soundbucket.core.download.RemoveFinished
import com.woodarddigital.soundbucket.core.download.toStatus

/** One line of the Downloads screen. */
data class DownloadRow(
    val id: String,
    val kind: String,
    val targetId: String,
    val title: String,
    val subtitle: String?,
    val coverHash: String?,
    val status: DownloadStatus,
    val auto: Boolean = false,
    val podcastId: String? = null,
) {
    /** The id the cover URL is built from: an episode shows its show's art. */
    val coverId: String get() = if (kind == DownloadKind.EPISODE) podcastId ?: targetId else targetId
}

fun DownloadEntity.toRow() = DownloadRow(id, kind, targetId, title, subtitle, coverHash, toStatus(), auto, podcastId)

data class DownloadsUiState(
    val usedBytes: Long = 0,
    /** 0 means no storage limit. */
    val capBytes: Long = 0,
    /** Free space on the volume the downloads are on; null while unknown. */
    val freeBytes: Long? = null,
    val wifiOnly: Boolean = true,
    val chargingOnly: Boolean = true,
    val externalStorage: Boolean = false,
    val externalAvailable: Boolean = false,
    val removeFinished: RemoveFinished = RemoveFinished.NEVER,
    val active: List<DownloadRow> = emptyList(),
    val books: List<DownloadRow> = emptyList(),
    val albums: List<DownloadRow> = emptyList(),
    val playlists: List<DownloadRow> = emptyList(),
    val episodes: List<DownloadRow> = emptyList(),
    val rules: List<AutoRuleEntity> = emptyList(),
    val offline: Boolean = false,
    val loaded: Boolean = true,
) {
    val isEmpty: Boolean get() = active.isEmpty() && books.isEmpty() && albums.isEmpty() && playlists.isEmpty() && episodes.isEmpty()

    /** How full the bar is: against the limit when there is one, else against what the phone has left. */
    val usedFraction: Float
        get() = when {
            capBytes > 0 -> (usedBytes.toFloat() / capBytes).coerceIn(0f, 1f)
            freeBytes != null && usedBytes + freeBytes > 0 -> (usedBytes.toFloat() / (usedBytes + freeBytes)).coerceIn(0f, 1f)
            else -> 0f
        }
}

/** Splits the records into the screen's sections. Anything not complete is "Downloading" (including errors and cancelled). */
fun sectionsOf(groups: List<DownloadEntity>): DownloadsUiState {
    val rows = groups.map { it.toRow() }
    val (done, active) = rows.partition { it.status.phase == DlPhase.Complete }
    return DownloadsUiState(
        active = active,
        books = done.filter { it.kind == DownloadKind.BOOK },
        albums = done.filter { it.kind == DownloadKind.ALBUM },
        playlists = done.filter { it.kind == DownloadKind.PLAYLIST || it.kind == DownloadKind.LIKED },
        episodes = done.filter { it.kind == DownloadKind.EPISODE },
    )
}

/** "12 files" style summary under a row. */
fun DownloadRow.meta(): String = when (kind) {
    DownloadKind.BOOK -> listOfNotNull(subtitle, formatBytes(status.totalBytes)).joinToString(" · ")
    DownloadKind.ALBUM, DownloadKind.PLAYLIST, DownloadKind.LIKED ->
        listOfNotNull(subtitle?.takeIf { kind == DownloadKind.ALBUM }, songCount(status.fileCount), formatBytes(status.totalBytes)).joinToString(" · ")
    else -> listOfNotNull(subtitle, formatBytes(status.totalBytes), if (auto) "Auto" else null).joinToString(" · ")
}

/** "Keep newest 3 unplayed · delete played after 7 days". */
fun AutoRuleEntity.summary(): String = when (kind) {
    AutoRuleKind.PODCAST -> buildString {
        append("Newest ").append(keepCount).append(" unplayed")
        deletePlayedDays?.let { append(" · delete played after ").append(if (it == 1) "1 day" else "$it days") }
    }
    AutoRuleKind.LIKED -> "Keeps all liked songs"
    else -> "Keeps this playlist up to date"
}

/** Storage limit choices in bytes (0 is no limit). */
val CAP_OPTIONS: List<Pair<Long, String>> = listOf(0L to "No limit") +
    listOf(1L, 2L, 5L, 10L, 20L, 50L).map { it * 1_000_000_000L to "$it GB" }

val REMOVE_FINISHED_OPTIONS: List<Pair<RemoveFinished, String>> = RemoveFinished.entries.map { it to it.label }

/** Is the group still working (a Cancel is useful)? */
val DownloadRow.running: Boolean get() = status.active

