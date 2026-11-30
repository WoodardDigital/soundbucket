package com.woodarddigital.soundbucket.core.download

import com.woodarddigital.soundbucket.core.database.entity.DownloadKind

/** One file a download needs. [urlPath] is relative to the server (`/api/...`). */
data class PlannedFile(
    val kind: String,
    val ownerId: String,
    val fileId: String? = null,
    val urlPath: String,
    val size: Long,
    val mime: String? = null,
    val needsAudioPrep: Boolean = false,
)

/** What a download of one book, album, playlist, Liked songs or episode consists of, taken from the cache at one moment. */
data class DownloadPlan(
    val kind: String,
    val targetId: String,
    val title: String,
    val subtitle: String?,
    val coverHash: String?,
    val files: List<PlannedFile>,
    /** Playlist tracks the account may not download (or that are not cached). */
    val skipped: Int = 0,
    /** A signature of the content (track ids, a smart playlist's hash) so a later change shows as stale. */
    val signature: String,
    val podcastId: String? = null,
)

/** Why a plan could not be made. */
sealed interface PlanResult {
    data class Ok(val plan: DownloadPlan) : PlanResult

    /** `canDownload` is false (a 403 `download_forbidden` waits behind that). */
    data object Forbidden : PlanResult

    /** Nothing is cached for it and the server could not be asked (offline). */
    data object Unavailable : PlanResult

    /** The server answered 404: it was deleted there. */
    data object Gone : PlanResult
}

/** Builds [DownloadPlan]s. The Room-backed one refreshes from the server first when it can, so a smart playlist is frozen as it is now. */
interface DownloadSources {
    suspend fun plan(kind: String, targetId: String): PlanResult
}

fun groupId(kind: String, targetId: String): String = DownloadKind.groupId(kind, targetId)

/** A short stable signature of an ordered id list (what changed shows as a different value). */
fun signatureOf(ids: List<String>, extra: String? = null): String {
    var h = 1125899906842597L
    for (id in ids) for (ch in id) h = 31 * h + ch.code
    return "${ids.size}:${java.lang.Long.toHexString(h)}${extra?.let { ":$it" } ?: ""}"
}
