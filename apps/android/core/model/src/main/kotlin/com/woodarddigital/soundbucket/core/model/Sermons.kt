package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

// Sermons (docs/SERMONS.md, "API"). Every field the server may leave out is nullable or defaulted, and unknown keys are
// ignored by the app's Json, so an older or newer server never breaks a list.

/** A sermon's place in a series. [position] is a number on the wire (null when unknown). */
@Serializable
data class SermonSeriesRef(val id: String, val name: String, val position: Double? = null)

/** The caller's progress on a sermon. [played] is the book `isFinished`. */
@Serializable
data class SermonProgress(
    val positionMs: Long = 0,
    val durationMs: Long = 0,
    val played: Boolean = false,
    val updatedAt: Long = 0,
)

@Serializable
data class SermonSummary(
    val id: String,
    val libraryId: String,
    val title: String,
    val preacher: PersonRef? = null,
    val series: SermonSeriesRef? = null,
    /** As stored: `YYYY`, `YYYY-MM` or `YYYY-MM-DD`. */
    val preachedOn: String? = null,
    val durationMs: Long? = null,
    /** The same cover URL the books use; its `v` query value is the cover hash. */
    val coverUrl: String? = null,
    val progress: SermonProgress? = null,
    val addedAt: Long = 0,
    /** The art hash behind [coverUrl]; the server may leave it out. */
    val coverHash: String? = null,
) : ContinueListeningEntry {
    /** The hash covers are keyed on (the `v` of the cover URL). */
    val coverKey: String? get() = coverHash ?: coverHashOf(coverUrl)
}

/** `GET /api/sermons/:id`: the summary fields plus [canDownload] and the book-shaped [files]. */
@Serializable
data class SermonDetail(
    val id: String,
    val libraryId: String,
    val title: String,
    val preacher: PersonRef? = null,
    val series: SermonSeriesRef? = null,
    val preachedOn: String? = null,
    val durationMs: Long? = null,
    val coverUrl: String? = null,
    val progress: SermonProgress? = null,
    val addedAt: Long = 0,
    val coverHash: String? = null,
    val canDownload: Boolean = false,
    val files: List<ItemFile> = emptyList(),
) {
    val coverKey: String? get() = coverHash ?: coverHashOf(coverUrl)

    fun toSummary() = SermonSummary(id, libraryId, title, preacher, series, preachedOn, durationMs, coverUrl, progress, addedAt, coverHash)
}

@Serializable
data class PreacherFacet(val id: String, val name: String, val count: Int = 0)

@Serializable
data class SermonSeriesFacet(val id: String, val name: String, val preacherId: String? = null, val count: Int = 0)

@Serializable
data class SermonFacets(
    val preachers: List<PreacherFacet> = emptyList(),
    val series: List<SermonSeriesFacet> = emptyList(),
)

/** `GET /api/sermons`. */
@Serializable
data class SermonsResponse(
    val items: List<SermonSummary> = emptyList(),
    val total: Int = 0,
    val facets: SermonFacets = SermonFacets(),
)

/** `POST /api/sermons/:id/played`. */
@Serializable
data class SermonPlayedRequest(val played: Boolean)

/** The `v` value of a cover URL (the cover hash), or null when there is none. */
fun coverHashOf(coverUrl: String?): String? {
    val query = coverUrl?.substringAfter('?', "")?.takeIf { it.isNotEmpty() } ?: return null
    val raw = query.split('&').firstOrNull { it.startsWith("v=") }?.removePrefix("v=")?.takeIf { it.isNotEmpty() } ?: return null
    return runCatching { java.net.URLDecoder.decode(raw, "UTF-8") }.getOrDefault(raw)
}
