package com.woodarddigital.soundbucket.shares

import com.woodarddigital.soundbucket.core.model.ShareKinds
import com.woodarddigital.soundbucket.core.model.ShareLimits
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.managementMessage

/** Words for snippet sharing, kept apart from the screens so the wording can be tested (the app keeps its text in code, not in resources). */
object ShareText {
    const val Offline = "Sharing needs a connection."
    const val Preparing = "Preparing your clip…"
    const val StillPreparing = "Your clip is still being prepared. The link already works and will play as soon as it is ready."
    const val Empty = "You haven't shared anything yet. Open a song, episode, audiobook or sermon and choose Share to send a short clip to a friend, or share a whole playlist from its menu. Links stop working after they expire, or when you revoke them."
    const val EmptyAdmin = "Nobody has an active share link."
    const val TooShortItem = "This is too short to share a clip of."
    const val CheckingLength = "Checking the length…"
    const val UnknownLength = "The length of this episode isn't known yet, so it can't be clipped"
    const val Disabled = "Sharing is turned off on this server."

    const val PlaylistTitle = "Share a playlist"
    const val PlaylistFailed = "Couldn't create the link. Try again."
    const val PlaylistEmpty = "This playlist has no songs that can be shared."
    const val PlaylistDisabled = "Sharing whole playlists is turned off on this server."

    /** "1 song", "12 songs". */
    fun songs(n: Int): String = if (n == 1) "1 song" else "$n songs"

    /**
     * What the confirm sheet says before a playlist link is made. The per-song cap sentence appears when a song is longer
     * than the music cap ([longestSongMs] known) or when it is not known and the cap is under [WHOLE_SONG_CAP_MS], the longest it can be.
     */
    fun playlistConfirm(trackCount: Int, ttlDays: Int, maxMusicMs: Long, longestSongMs: Long?): String {
        val listen = if (trackCount == 1) "the song" else "the $trackCount songs"
        val base = "Anyone with the link can listen to $listen in this playlist. It is a copy of the playlist as it is now; " +
            "later changes are not included. It stops working after $ttlDays days, or when you revoke it in My shares."
        val capped = if (longestSongMs != null) longestSongMs > maxMusicMs else maxMusicMs < WHOLE_SONG_CAP_MS
        return if (capped) "$base Each song plays for up to ${capText(maxMusicMs)}." else base
    }

    /** The server's own limit for the music cap; at it every song is shared whole (up to ten minutes). */
    const val WHOLE_SONG_CAP_MS = 600_000L

    /** The line under a link in My shares and the admin list: a clip's range, or a playlist's song count. */
    fun detail(kind: String, startMs: Long, endMs: Long, trackCount: Int?, subtitle: String?, clock: (Long) -> String): String =
        if (kind == ShareKinds.PLAYLIST) {
            trackCount?.let { songs(it) } ?: subtitle?.takeIf { it.isNotBlank() } ?: "Playlist"
        } else {
            "${clock(startMs)} to ${clock(endMs)} · ${capText(endMs - startMs)}"
        }

    fun expiryNote(ttlDays: Int): String = "Anyone with the link can listen to this clip. It stops working after $ttlDays days, or when you revoke it in My shares."

    fun playlistExpiryNote(ttlDays: Int): String = "Anyone with the link can listen to this playlist as it is now. It stops working after $ttlDays days, or when you revoke it in My shares."

    /** "60 seconds", "5 minutes", "2 hours", "1 hour 30 minutes". */
    fun capText(ms: Long): String {
        val s = (ms / 1000).coerceAtLeast(0)
        if (s < 120 || s % 60 != 0L) return "$s seconds"
        val h = s / 3600
        val m = (s % 3600) / 60
        val hours = if (h == 1L) "1 hour" else "$h hours"
        return when {
            h == 0L -> "$m minutes"
            m == 0L -> hours
            else -> "$hours $m ${if (m == 1L) "minute" else "minutes"}"
        }
    }

    /** What the server's `invalid_range` means in plain words. */
    fun rangeCap(kind: ShareKind, maxMs: Long): String = "Clips of ${kind.noun} can be up to ${capText(maxMs)}."

    fun rangeMin(minMs: Long): String = "Clips must be at least ${capText(minMs)} long."

    /** The note under a book or sermon clip the server cut short at the end of its audio file. */
    fun clamped(requestedEndMs: Long, usedEndMs: Long, clock: (Long) -> String): String =
        "This clip ends at ${clock(usedEndMs)} instead of ${clock(requestedEndMs)}, where that part of the audio ends. It plays the same for anyone with the link."

    /** "Expires in 5 days", "Expires in 3 hours". */
    fun expires(expiresAt: Long, now: Long): String {
        val left = expiresAt - now
        return when {
            left <= 0 -> "Expired"
            left < 3_600_000 -> "Expires in under an hour"
            left < 86_400_000 -> "Expires in ${left / 3_600_000} hours"
            else -> {
                val days = (left + 86_399_999) / 86_400_000
                if (days == 1L) "Expires in 1 day" else "Expires in $days days"
            }
        }
    }

    fun plays(n: Int): String = if (n == 1) "1 play" else "$n plays"

    /** The kind as a word for a list row. */
    fun kindLabel(kind: String): String = when (kind) {
        ShareKinds.TRACK -> "Song"
        ShareKinds.EPISODE -> "Episode"
        ShareKinds.SERMON -> "Sermon"
        ShareKinds.BOOK -> "Audiobook"
        ShareKinds.PLAYLIST -> "Playlist"
        else -> "Link"
    }

    fun failure(code: String?): String = when (code) {
        "source_unavailable" -> "The audio for this isn't available right now. Try again later."
        "unsupported_audio" -> "This audio can't be cut into a clip."
        "too_large" -> "That clip is too large to prepare. Try a shorter one."
        else -> "The clip couldn't be prepared. Try again."
    }

    /** The sentence for a failed create (or any share call). [kind] and [limits] fill in the cap of an `invalid_range`. */
    fun error(e: Throwable, kind: ShareKind? = null, limits: ShareLimits? = null): String {
        val err = e as? ApiException ?: return e.managementMessage()
        if (err.isNetwork) return Offline
        return when {
            err.status == 429 -> {
                val min = err.retryAfterSec?.let { (it + 59) / 60 }
                if (min != null) "You've made a lot of links lately. Try again in $min min." else "You've made a lot of links lately. Try again later."
            }
            err.code == "invalid_range" -> {
                val max = err.maxMs ?: kind?.let { limits?.let { l -> it.capMs(l) } }
                val min = err.minMs ?: limits?.minMs
                when {
                    kind != null && max != null -> rangeCap(kind, max) + (min?.let { " " + rangeMin(it) } ?: "")
                    min != null -> rangeMin(min)
                    else -> "That part can't be shared. Pick a different range."
                }
            }
            err.code == "range_too_short" -> "That part starts too close to the end of its audio file. Move the start earlier."
            err.code == "sharing_disabled" -> Disabled
            err.code == "playlist_sharing_disabled" -> PlaylistDisabled
            err.code == "empty_playlist" -> PlaylistEmpty
            err.code == "playlist_too_long" -> {
                val max = err.maxTracks ?: limits?.maxPlaylistTracks?.takeIf { it > 0 }
                if (max != null) "This playlist has more than $max songs, which is the most that can be shared." else "This playlist has too many songs to share."
            }
            err.code == "too_many_shares" -> "You have too many active links. Revoke some in My shares first."
            err.code == "share_busy" -> "The server is busy cutting other clips. Try again in a moment."
            err.status == 404 -> if (kind == ShareKind.Playlist) "That playlist can't be shared any more." else "That can't be shared any more."
            err.status in 500..599 -> "The server had a problem. Try again in a moment."
            else -> "Couldn't create the link. Try again."
        }
    }

    fun revokeError(e: Throwable): String {
        val err = e as? ApiException ?: return e.managementMessage()
        return when {
            err.isNetwork -> Offline
            err.status == 404 -> "That link is already gone."
            else -> "Couldn't revoke that link. Try again."
        }
    }
}
