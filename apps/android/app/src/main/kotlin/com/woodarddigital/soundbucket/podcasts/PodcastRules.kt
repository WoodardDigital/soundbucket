package com.woodarddigital.soundbucket.podcasts

import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.Online
import com.woodarddigital.soundbucket.core.designsystem.formatBytes
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.PodcastCapabilities
import com.woodarddigital.soundbucket.core.model.PodcastCreateRequest
import com.woodarddigital.soundbucket.core.model.PodcastDetail
import com.woodarddigital.soundbucket.core.model.PodcastPatchRequest
import com.woodarddigital.soundbucket.core.model.Retention
import com.woodarddigital.soundbucket.core.model.YoutubeOptions
import com.woodarddigital.soundbucket.core.model.YoutubePodcastCreateRequest
import com.woodarddigital.soundbucket.core.model.YoutubeResolved
import com.woodarddigital.soundbucket.core.model.YoutubeSourceBody

// The rules of the podcast write screens in plain code, as `apps/web/src/lib/podcasts/format.ts` has them, so they can be
// tested without a screen.

/** The text of a failed add or change, by the server's code (the web's `ADD_ERRORS`). */
val ADD_ERRORS: Map<String, String> = mapOf(
    "feed_url_invalid" to "That doesn't look like a feed address.",
    "feed_url_blocked" to "That address isn't allowed. SoundBucket only fetches public feeds.",
    "feed_unreachable" to "Couldn't reach that feed. Check the address and try again.",
    "feed_too_large" to "That feed is too large.",
    "not_a_feed" to "That address isn't a podcast feed.",
    "no_playable_episodes" to "That feed has no audio or video episodes (YouTube and Spotify-only shows aren't supported).",
    "bucket_read_only" to "This server's bucket is read-only, so episodes can't be kept on it. Streaming works.",
    "no_storage_allowance" to "You have no storage allowance, so episodes can't be saved. Streaming works.",
    "quota_exceeded" to "Your storage is full, so episodes can't be saved. Streaming works.",
    "drive_read_only" to "Saving to Google Drive is turned off on this server. Streaming works.",
    "storage_full" to "Your Google Drive is full. Free some space in Drive, then try again.",
    "drive_owner_only" to "Only the person who owns this Google Drive library can change what's saved in it. You can still follow and play.",
    "rate_limited" to "Too many tries. Wait a moment.",
    "already_subscribed" to "Already added",
    "podcasts_disabled" to "Podcasts are turned off on this server.",
    "wrong_library_kind" to "That library isn't a podcast library.",
    "invalid_request" to "Check the values and try again.",
    "youtube_disabled" to "YouTube sources are turned off on this server.",
    "youtube_channel_limit" to "This server has reached its limit of YouTube sources.",
    "youtube_video_not_supported" to "That is a single video. Paste a channel or playlist link instead.",
    "youtube_list_not_supported" to "That kind of YouTube list isn't supported. Paste a channel or a playlist link instead.",
    "youtube_host_not_supported" to "That isn't a YouTube address.",
    "youtube_input_invalid" to "That doesn't look like a YouTube channel or playlist. Check the link and try again.",
    "youtube_blocked" to "YouTube is blocking this server right now. Try again later, or ask your admin.",
)

/** What to say about a YouTube episode that has no copy yet (`youtube_not_ready` with its `state`). */
fun youtubeNotReadyText(state: String?): String = when (state) {
    "downloading" -> "Downloading…"
    "failed" -> "Download failed"
    else -> "Not downloaded yet"
}

/** The list-row note for a YouTube episode: null when the state is unknown or the episode already has its copy. */
fun youtubeRowNote(preserveState: String?, preserved: Boolean): String? {
    if (preserveState == null || preserved || preserveState == "done") return null
    return youtubeNotReadyText(when (preserveState) { "failed" -> "failed"; "none" -> "not_downloaded"; else -> "downloading" })
}

/** A YouTube show's `listError` code in words. */
fun youtubeListErrorText(code: String?): String = when (code) {
    "bot_check" -> "YouTube is asking this server to prove it isn't a bot."
    "list_failed" -> "the list couldn't be read."
    null, "" -> "unknown error."
    else -> "$code."
}

val READ_ONLY_TEXT: String = ADD_ERRORS.getValue("bucket_read_only")

/** What to say for a failed podcast call. [fallback] is the line for a code with no entry. */
fun podcastFailureText(result: Online<*>, fallback: String = "Couldn't add that podcast. Try again."): String = when (result) {
    is Online.Ok -> ""
    Online.Offline -> "You're offline"
    is Online.Failed -> ADD_ERRORS[result.code] ?: if (result.status == 429) ADD_ERRORS.getValue("rate_limited") else fallback
}

/** The discover search's failure line (the web's wording). */
fun discoverFailureText(result: Online<*>): String = when (result) {
    is Online.Ok -> ""
    Online.Offline -> "You're offline"
    is Online.Failed -> if (result.code == "rate_limited" || result.status == 429) "Too many tries. Wait a moment." else "Search is unavailable right now."
}

/** Short reason "Save episodes to storage" is unavailable; null when it is available. */
fun preserveBlockedText(c: PodcastCapabilities): String? {
    if (c.preserve) return null
    return when (c.preserveReason) {
        "read_only" -> "Storage is read-only"
        "no_allowance" -> "No storage allowance"
        "full" -> c.storage?.let { "Storage full: ${formatBytes(it.usedBytes)} of ${formatBytes(it.maxBytes)} used" } ?: "Storage full"
        else -> READ_ONLY_TEXT
    }
}

/** Where a podcast library keeps saved episodes. */
enum class PodcastStorageWhere { Server, Drive }

/** The storage choice of one podcast library (the web's `podcastStorageFor`). */
data class PodcastStorage(val where: PodcastStorageWhere, val allowed: Boolean, val blocked: String?) {
    /** Help under "Save episodes", by where they go. */
    val preserveHelp: String
        get() = if (where == PodcastStorageWhere.Drive) DRIVE_PRESERVE_HELP else SERVER_PRESERVE_HELP

    val saveLabel: String get() = if (where == PodcastStorageWhere.Drive) "Save episodes to your Google Drive" else "Save episodes to storage"
    val savedLabel: String get() = if (where == PodcastStorageWhere.Drive) "Saved to your Google Drive" else "Saved to storage"

    companion object {
        const val SERVER_PRESERVE_HELP = "Copies episodes into the server's storage so they survive the feed removing them."
        const val DRIVE_PRESERVE_HELP = "Copies episodes into this folder in your Google Drive so they survive the feed removing them."
        const val DRIVE_BLOCKED = "Google Drive can't be written to right now. Reconnect to save episodes."
    }
}

/**
 * A Drive library saves into the person's own Google Drive, so the server's allowance does not apply: it is offered unless
 * Drive can't be written to. Any other library follows the server's [caps] (null = not loaded yet, treated as allowed).
 */
fun podcastStorageFor(lib: MeLibrary?, caps: PodcastCapabilities?): PodcastStorage {
    if (lib?.storageType == "gdrive") {
        val ok = lib.uploads?.available != false
        return PodcastStorage(PodcastStorageWhere.Drive, ok, if (ok) null else PodcastStorage.DRIVE_BLOCKED)
    }
    return PodcastStorage(PodcastStorageWhere.Server, caps?.preserve ?: true, caps?.let(::preserveBlockedText))
}

enum class RetentionChoice(val wire: String, val label: String) {
    All("all", "Keep all"),
    LastN("last_n", "Last N episodes"),
    Days("days", "Last N days"),
    ;

    /** Allowed values, or null for "keep all". */
    val range: IntRange? get() = when (this) { All -> null; LastN -> 1..1000; Days -> 1..3650 }

    companion object {
        fun of(wire: String): RetentionChoice = entries.firstOrNull { it.wire == wire } ?: All
    }
}

fun retentionValid(kind: RetentionChoice, value: Int?): Boolean {
    val range = kind.range ?: return true
    return value != null && value in range
}

/** The storage settings the add and mode sheets edit. [retentionValue] and [backfill] are typed text. */
data class StorageDraft(
    val preserve: Boolean = false,
    val retention: RetentionChoice = RetentionChoice.All,
    val retentionValue: String = "30",
    val keepVideo: Boolean = false,
    val backfill: String = "0",
) {
    val valid: Boolean get() = !preserve || retentionValid(retention, retentionValue.trim().toIntOrNull())

    private fun retentionBody() = Retention(retention.wire, if (retention == RetentionChoice.All) null else retentionValue.trim().toInt())
    private fun backfillN() = backfill.trim().toIntOrNull()?.takeIf { it > 0 }

    /** The body of `POST /api/podcasts`; storage fields only when saving is on and allowed. */
    fun toCreate(libraryId: String, feedUrl: String, preserveAllowed: Boolean) =
        if (preserve && preserveAllowed) {
            PodcastCreateRequest(libraryId, feedUrl.trim(), "preserve", retentionBody(), keepVideo, backfillN())
        } else {
            PodcastCreateRequest(libraryId, feedUrl.trim())
        }

    /** The body of `PATCH /api/podcasts/:id`. */
    fun toPatch() =
        if (preserve) PodcastPatchRequest("preserve", retentionBody(), keepVideo, backfillN()) else PodcastPatchRequest("stream")

    companion object {
        /** Start from the show's current settings each time the mode sheet opens. */
        fun of(show: PodcastDetail) = StorageDraft(
            preserve = show.storageMode == "preserve",
            retention = RetentionChoice.of(show.retention.kind),
            retentionValue = (show.retention.value ?: 30).toString(),
            keepVideo = show.keepVideo,
        )
    }
}

/**
 * The options of a YouTube source (YOUTUBE-ADSKIP-SPEC 9.9) as typed. "Skip Shorts" is on by default, audio only is on, there
 * is no length limit, and the latest ten videos are added.
 */
data class YoutubeDraft(
    val audioOnly: Boolean = true,
    val skipShorts: Boolean = true,
    val maxMinutes: String = "",
    val backfill: String = YoutubeOptions.DEFAULT_BACKFILL.toString(),
) {
    private val maxMinutesValue: Int? get() = maxMinutes.trim().toIntOrNull()?.takeIf { it > 0 }

    /** An empty length means no limit; a typed one must be a positive number, and the backfill 0 to the server's cap. */
    val valid: Boolean
        get() = (maxMinutes.isBlank() || maxMinutesValue != null) && (backfill.isBlank() || backfill.trim().toIntOrNull() in 0..YoutubeOptions.MAX_BACKFILL)

    fun options() = YoutubeOptions(
        audioOnly = audioOnly,
        maxMinutes = maxMinutesValue,
        skipShorts = skipShorts,
        backfill = backfill.trim().toIntOrNull()?.coerceIn(0, YoutubeOptions.MAX_BACKFILL) ?: YoutubeOptions.DEFAULT_BACKFILL,
    )

    /** The body of `POST /api/podcasts` for what the server resolved. */
    fun toCreate(libraryId: String, source: YoutubeResolved) =
        YoutubePodcastCreateRequest(libraryId, YoutubeSourceBody(kind = source.kind, id = source.id, options = options()))
}

/**
 * Who sees what on a show's page, as on the web: the server decides [PodcastDetail.canManage] (the person who added the
 * feed, a library admin, or a server admin); pinning stays with library admins and server admins.
 */
object PodcastGating {
    /** "Add podcast": any account with a podcast library, while the server has podcasts on. */
    fun canAdd(me: MeSnapshot): Boolean = me.podcastsAvailable

    fun canManage(show: PodcastDetail): Boolean = show.canManage

    fun canPin(show: PodcastDetail, me: MeSnapshot): Boolean =
        show.canManage && (me.user?.isAdmin == true || me.libraries.any { it.id == show.libraryId && it.role == "library_admin" })

    /** Refresh, Change mode, Copy feed link, Clear saved copies and Remove: managers only (the server answers 403 otherwise). */
    fun canManageMenu(show: PodcastDetail): Boolean = show.canManage

    /** "Clear saved copies" makes sense for a show that streams but still has copies on the server. */
    fun canClearPreserved(show: PodcastDetail): Boolean = show.canManage && show.storageMode == "stream" && show.preservedCount > 0

    /** The "also delete copies" choice appears when the server can delete from the bucket and the show has copies. */
    fun canDeletePreserved(show: PodcastDetail, caps: PodcastCapabilities?): Boolean = caps?.preserve == true && show.preservedCount > 0

    /** The pin button is enabled while the server can store copies, or to take an existing pin away. */
    fun pinEnabled(pinned: Boolean, caps: PodcastCapabilities?): Boolean = pinned || caps?.preserve != false
}
