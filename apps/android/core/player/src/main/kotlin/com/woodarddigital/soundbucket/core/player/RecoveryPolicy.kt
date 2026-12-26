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

    /**
     * The device is offline: show "Waiting for connection" and open the item again when the network returns, or after
     * [probeMs] at the latest (in case the system's idea of "online" is wrong). Not counted as a retry.
     */
    data class WaitForNetwork(val probeMs: Long) : Recovery

    /** Stop and show [message]. [source] is `stream`, `download` or `network` (not reported) for the error report. */
    data class Fail(val message: String, val source: String) : Recovery
}

/**
 * The retry rules of the web player (inventory 2.4 and 2.7): up to 3 retries after 1, 2 and 4 s, each one dropping the
 * cached URL (a 403 on an expired presigned URL is the usual cause) and reopening at the current position. Episodes
 * from a presigned or publisher URL try the server's proxy `fallbackUrl` first. A track the server calls unavailable is
 * skipped at once. A broken downloaded copy is never retried. After the retries a music track is skipped and a book or
 * episode fails.
 *
 * A network error with no server response, while the device is offline or after the quick retries, is not a failure of the item: the player waits for the connection (up to
 * [MAX_WAIT_MS]) without counting retries, so a tunnel or a rural drive does not skip tracks or stop a book. Downloaded
 * items never get here offline (they play from the file), and a fully cached stream needs no network either.
 */
object RecoveryPolicy {
    const val MAX_RETRIES = 3
    const val CHECK_CONNECTION = "Can't play. Check your connection."
    const val BAD_DOWNLOAD = "Can't play this download. Remove it and download again."
    const val GONE = "This book is no longer available."
    const val WAITING = "Waiting for connection…"
    const val NO_CONNECTION = "No connection. Tap Retry when you're back online."

    /** How long one outage may pause playback before it becomes an error with a Retry button. */
    const val MAX_WAIT_MS = 10 * 60_000L

    /** While waiting, the item is opened again this often even if the system still says offline. */
    const val PROBE_MS = 30_000L

    /** Errors that mean "could not reach anything", as opposed to a server answer or a bad file. */
    private val NETWORK_CODES = setOf(
        PlaybackException.ERROR_CODE_IO_UNSPECIFIED,
        PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
        PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
    )

    fun backoffMs(attempt: Int): Long = 1_000L shl (attempt - 1).coerceIn(0, 2)

    @UnstableApi
    fun decide(
        error: PlaybackException,
        kind: PlayKind?,
        local: Boolean,
        attempt: Int,
        canFallBack: Boolean,
        online: Boolean = true,
        waitedMs: Long = 0,
        lanOnly: Boolean = false,
    ): Recovery {
        val cause = generateSequence<Throwable>(error) { it.cause }.toList()
        if (cause.any { it is TrackUnavailableException }) return if (kind == PlayKind.Track) Recovery.Skip else Recovery.Fail(CHECK_CONNECTION, "stream")
        cause.filterIsInstance<YoutubeNotReadyException>().firstOrNull()?.let { return Recovery.NotReady(it.text) }
        if (local) return Recovery.Fail(BAD_DOWNLOAD, "download")
        val http = cause.filterIsInstance<HttpDataSource.InvalidResponseCodeException>().firstOrNull()
        val noAnswer = http == null && error.errorCode in NETWORK_CODES
        // Offline, or the quick retries are used up and the server never answered: wait for the connection. Android keeps
        // calling a dead network "validated" for a long time, and every track streams from the same server, so skipping
        // would only burn the queue. A network that is never validated (a LAN-only server) gets the quick retries first.
        if (noAnswer && ((!online && !lanOnly) || attempt >= MAX_RETRIES)) {
            return if (waitedMs >= MAX_WAIT_MS) Recovery.Fail(NO_CONNECTION, "network") else Recovery.WaitForNetwork(minOf(PROBE_MS, MAX_WAIT_MS - waitedMs))
        }
        if (http?.responseCode == 404 && kind == PlayKind.Book) return Recovery.Fail(GONE, "stream")
        if (kind == PlayKind.Episode && canFallBack) return Recovery.Retry(0, fallback = true)
        if (attempt < MAX_RETRIES) return Recovery.Retry(backoffMs(attempt + 1))
        return if (kind == PlayKind.Track) Recovery.Skip else Recovery.Fail(CHECK_CONNECTION, "stream")
    }
}
