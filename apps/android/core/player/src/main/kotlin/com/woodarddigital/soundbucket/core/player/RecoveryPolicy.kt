package com.woodarddigital.soundbucket.core.player

import androidx.media3.common.PlaybackException
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.HttpDataSource

/** What to do after a playback error. */
sealed interface Recovery {
    /** Open the item again at the same position after [delayMs]. [fallback] switches an episode to its proxy URL. */
    data class Retry(val delayMs: Long, val fallback: Boolean = false) : Recovery

    /** Give up on a music track and go to the next one. */
    data object Skip : Recovery

    /** A YouTube episode with no copy yet: stop and show [message] ("Downloading…"). Not retried, not reported. */
    data class NotReady(val message: String) : Recovery

    /** Stop and show [message]. [source] is `stream` or `download` for the error report. */
    data class Fail(val message: String, val source: String) : Recovery
}

/**
 * The retry rules of the web player (inventory 2.4 and 2.7): up to 3 retries after 1, 2 and 4 s, each one dropping the
 * cached URL (a 403 on an expired presigned URL is the usual cause) and reopening at the current position. Episodes
 * from a presigned or publisher URL try the server's proxy `fallbackUrl` first. A track the server calls unavailable is
 * skipped at once. A broken downloaded copy is never retried. After the retries a music track is skipped and a book or
 * episode fails.
 */
object RecoveryPolicy {
    const val MAX_RETRIES = 3
    const val CHECK_CONNECTION = "Can't play. Check your connection."
    const val BAD_DOWNLOAD = "Can't play this download. Remove it and download again."
    const val GONE = "This book is no longer available."

    fun backoffMs(attempt: Int): Long = 1_000L shl (attempt - 1).coerceIn(0, 2)

    @UnstableApi
    fun decide(
        error: PlaybackException,
        kind: PlayKind?,
        local: Boolean,
        attempt: Int,
        canFallBack: Boolean,
    ): Recovery {
        val cause = generateSequence<Throwable>(error) { it.cause }.toList()
        if (cause.any { it is TrackUnavailableException }) return if (kind == PlayKind.Track) Recovery.Skip else Recovery.Fail(CHECK_CONNECTION, "stream")
        cause.filterIsInstance<YoutubeNotReadyException>().firstOrNull()?.let { return Recovery.NotReady(it.text) }
        if (local) return Recovery.Fail(BAD_DOWNLOAD, "download")
        val http = cause.filterIsInstance<HttpDataSource.InvalidResponseCodeException>().firstOrNull()
        if (http?.responseCode == 404 && kind == PlayKind.Book) return Recovery.Fail(GONE, "stream")
        if (kind == PlayKind.Episode && canFallBack) return Recovery.Retry(0, fallback = true)
        if (attempt < MAX_RETRIES) return Recovery.Retry(backoffMs(attempt + 1))
        return if (kind == PlayKind.Track) Recovery.Skip else Recovery.Fail(CHECK_CONNECTION, "stream")
    }
}
