package com.woodarddigital.soundbucket.requests

import com.woodarddigital.soundbucket.core.model.MusicRequestView
import com.woodarddigital.soundbucket.core.model.RequestStatus

/** Plain-language copy for album requests (the web's `lib/requests/status.ts`). */
fun percentOf(progress: Double?): Int? = progress?.takeIf { it.isFinite() }?.let { Math.round(it * 100).toInt().coerceIn(0, 100) }

fun chipLabel(status: String): String = when (status) {
    RequestStatus.PENDING -> "Waiting"
    RequestStatus.REJECTED -> "Not approved"
    RequestStatus.SENT -> "Looking"
    RequestStatus.DOWNLOADING -> "Downloading"
    RequestStatus.IMPORTED -> "Almost ready"
    RequestStatus.AVAILABLE -> "Ready"
    RequestStatus.STALLED -> "Not found yet"
    RequestStatus.FAILED -> "Problem"
    RequestStatus.CANCELLED -> "Cancelled"
    else -> status
}

fun statusLine(r: MusicRequestView): String = when (r.status) {
    RequestStatus.PENDING -> "Waiting for approval"
    RequestStatus.REJECTED -> r.reason?.takeIf { it.isNotBlank() }?.let { "Not approved: $it" } ?: "Not approved"
    RequestStatus.SENT -> "Looking for it"
    RequestStatus.DOWNLOADING -> percentOf(r.progress)?.let { "Downloading · $it%" } ?: "Downloading"
    RequestStatus.IMPORTED -> "Almost ready"
    RequestStatus.AVAILABLE -> "Ready"
    RequestStatus.STALLED -> "Not found yet. Still watching for it"
    RequestStatus.FAILED -> "Couldn't request this. An admin has been told"
    RequestStatus.CANCELLED -> "Cancelled"
    else -> r.status
}

/** EP, Single, Live or Compilation; a plain album gets none. */
fun typeLabel(type: String?, secondary: List<String> = emptyList()): String? {
    for (want in listOf("Live", "Compilation")) if (secondary.any { it.equals(want, ignoreCase = true) }) return want
    return when (type?.lowercase()) {
        "ep" -> "EP"
        "single" -> "Single"
        else -> null
    }
}

fun metaLine(artist: String, year: Int?, type: String?, secondary: List<String> = emptyList()): String =
    listOfNotNull(artist, year?.toString(), typeLabel(type, secondary)).joinToString(" · ")

/** Red for the two states that went wrong. */
fun isProblem(status: String): Boolean = status == RequestStatus.FAILED || status == RequestStatus.REJECTED

/** Requested again is allowed from these. */
val REQUESTABLE_AGAIN = setOf(RequestStatus.REJECTED, RequestStatus.CANCELLED, RequestStatus.FAILED)

/** The requester may delete their own request in these statuses (the server's rule for `DELETE /api/requests/:id`). */
val REQUESTER_DELETABLE = setOf(RequestStatus.PENDING, RequestStatus.AVAILABLE, RequestStatus.REJECTED, RequestStatus.CANCELLED, RequestStatus.FAILED)

/** Approvers may delete any request; the requester only their own, once it is settled or still waiting. */
fun canDelete(r: MusicRequestView, approver: Boolean): Boolean = approver || (r.mine && r.status in REQUESTER_DELETABLE)

/** Lidarr may already know about a request in one of these, so deleting it says Lidarr keeps it. */
fun sentToLidarr(status: String): Boolean =
    status in setOf(RequestStatus.SENT, RequestStatus.DOWNLOADING, RequestStatus.IMPORTED, RequestStatus.STALLED)

/** The confirm text for deleting [r]. */
fun deleteConfirmText(r: MusicRequestView): String =
    if (sentToLidarr(r.status)) {
        "This stops tracking ${r.title} here and removes it from every list. It does not remove anything from Lidarr, so Lidarr may still fetch it."
    } else {
        "${r.title} will be removed from every list. This can't be undone."
    }

/** The approver queue's tabs and the statuses each lists (the web's `/admin/requests`). */
enum class QueueTab(val label: String, val statuses: List<String>) {
    Waiting("Waiting for approval", listOf(RequestStatus.PENDING)),
    Progress("In progress", listOf(RequestStatus.SENT, RequestStatus.DOWNLOADING, RequestStatus.IMPORTED)),
    Problems("Problems", listOf(RequestStatus.STALLED, RequestStatus.FAILED)),
    Done("Done", listOf(RequestStatus.AVAILABLE, RequestStatus.REJECTED, RequestStatus.CANCELLED)),
}

/** Which approver buttons a request in this state gets. */
data class QueueActions(val approve: Boolean, val reject: Boolean, val retry: Boolean, val cancel: Boolean)

fun queueActions(status: String): QueueActions = QueueActions(
    approve = status == RequestStatus.PENDING,
    reject = status == RequestStatus.PENDING,
    retry = status == RequestStatus.FAILED || status == RequestStatus.STALLED,
    cancel = status in setOf(RequestStatus.PENDING, RequestStatus.SENT, RequestStatus.DOWNLOADING, RequestStatus.IMPORTED, RequestStatus.STALLED, RequestStatus.FAILED),
)
