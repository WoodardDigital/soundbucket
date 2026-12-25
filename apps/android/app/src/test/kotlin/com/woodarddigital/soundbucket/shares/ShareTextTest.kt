package com.woodarddigital.soundbucket.shares

import com.woodarddigital.soundbucket.core.model.ShareLimits
import com.woodarddigital.soundbucket.core.network.ApiException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ShareTextTest {
    private val limits = ShareLimits(enabled = true)

    private fun api(status: Int, code: String, retry: Int? = null, maxMs: Long? = null, minMs: Long? = null) =
        ApiException(status, code, "x", retry, maxMs = maxMs, minMs = minMs)

    @Test fun `the cap in the server's answer is the one shown`() {
        val msg = ShareText.error(api(400, "invalid_range", maxMs = 60_000, minMs = 5_000), ShareKind.Track, limits)
        assertTrue(msg, msg.startsWith("Clips of songs can be up to 60 seconds."))
        assertTrue(msg, msg.contains("at least 5 seconds"))
    }

    @Test fun `spoken caps read in minutes`() {
        assertEquals(
            "Clips of sermons can be up to 5 minutes. Clips must be at least 5 seconds long.",
            ShareText.error(api(400, "invalid_range", maxMs = 300_000, minMs = 5_000), ShareKind.Sermon, limits),
        )
    }

    @Test fun `without extras in the error the limits fill the cap in`() {
        assertTrue(ShareText.error(api(400, "invalid_range"), ShareKind.Episode, limits).startsWith("Clips of episodes can be up to 5 minutes."))
    }

    @Test fun `the plain cases have plain words`() {
        assertEquals(ShareText.Disabled, ShareText.error(api(403, "sharing_disabled")))
        assertTrue(ShareText.error(api(409, "too_many_shares")).contains("too many active links"))
        assertTrue(ShareText.error(api(503, "share_busy", retry = 5)).contains("busy"))
        assertTrue(ShareText.error(api(404, "not_found")).contains("can't be shared"))
        assertEquals("You've made a lot of links lately. Try again in 2 min.", ShareText.error(api(429, "rate_limited", retry = 61)))
        assertEquals(ShareText.Offline, ShareText.error(ApiException.network(java.io.IOException("x"))))
        assertTrue(ShareText.error(api(400, "range_too_short")).contains("Move the start earlier"))
    }

    @Test fun `failures say what to do`() {
        assertTrue(ShareText.failure("source_unavailable").contains("isn't available"))
        assertTrue(ShareText.failure("too_large").contains("shorter"))
        assertTrue(ShareText.failure("unsupported_audio").contains("can't be cut"))
        assertTrue(ShareText.failure("build_failed").contains("Try again"))
        assertTrue(ShareText.failure(null).contains("Try again"))
    }

    @Test fun `expiry reads in days or hours`() {
        val day = 86_400_000L
        assertEquals("Expires in 30 days", ShareText.expires(30 * day, 0))
        assertEquals("Expires in 1 day", ShareText.expires(day, 0))
        assertEquals("Expires in 2 days", ShareText.expires(day + 5, 0))
        assertEquals("Expires in 5 hours", ShareText.expires(5 * 3_600_000L, 0))
        assertEquals("Expires in under an hour", ShareText.expires(10_000, 0))
        assertEquals("Expired", ShareText.expires(0, 5))
    }

    @Test fun `cap text`() {
        assertEquals("60 seconds", ShareText.capText(60_000))
        assertEquals("90 seconds", ShareText.capText(90_000))
        assertEquals("5 minutes", ShareText.capText(300_000))
        assertEquals("5 seconds", ShareText.capText(5_000))
    }

    @Test fun `the playlist confirm says the count, the days and the cap when songs may be cut`() {
        val t = ShareText.playlistConfirm(12, 30, 60_000, null)
        assertEquals(
            "Anyone with the link can listen to the 12 songs in this playlist. It is a copy of the playlist as it is now; later changes are not included. " +
                "It stops working after 30 days, or when you revoke it in My shares. Each song plays for up to 60 seconds.",
            t,
        )
    }

    @Test fun `the cap sentence is left out when every song fits`() {
        assertTrue(!ShareText.playlistConfirm(3, 30, 60_000, 45_000).contains("Each song"))
        assertTrue(ShareText.playlistConfirm(3, 30, 60_000, 61_000).contains("Each song plays for up to 60 seconds."))
        // Unknown lengths: shown for any cap under ten minutes, not at ten.
        assertTrue(ShareText.playlistConfirm(3, 30, 599_000, null).contains("Each song"))
        assertTrue(!ShareText.playlistConfirm(3, 30, 600_000, null).contains("Each song"))
        assertTrue(ShareText.playlistConfirm(3, 30, 600_000, 700_000).contains("up to 10 minutes"))
    }

    @Test fun `one song is not plural`() {
        assertEquals("1 song", ShareText.songs(1))
        assertEquals("2 songs", ShareText.songs(2))
        assertTrue(ShareText.playlistConfirm(1, 7, 60_000, null).contains("the song in this playlist"))
    }

    @Test fun `playlist errors have friendly words`() {
        assertEquals(
            "This playlist has more than 200 songs, which is the most that can be shared.",
            ShareText.error(ApiException(400, "playlist_too_long", "x", maxTracks = 200), ShareKind.Playlist, limits),
        )
        assertEquals(
            "This playlist has more than 75 songs, which is the most that can be shared.",
            ShareText.error(ApiException(400, "playlist_too_long", "x"), ShareKind.Playlist, limits.copy(maxPlaylistTracks = 75)),
        )
        assertEquals(ShareText.PlaylistEmpty, ShareText.error(api(400, "empty_playlist"), ShareKind.Playlist))
        assertEquals(ShareText.PlaylistDisabled, ShareText.error(api(403, "playlist_sharing_disabled"), ShareKind.Playlist))
        assertEquals("That playlist can't be shared any more.", ShareText.error(api(404, "not_found"), ShareKind.Playlist))
    }

    @Test fun `a list row names the kind and a playlist shows songs where a clip shows a range`() {
        assertEquals("Playlist", ShareText.kindLabel("playlist"))
        assertEquals("Song", ShareText.kindLabel("track"))
        assertEquals("Audiobook", ShareText.kindLabel("book"))
        assertEquals("Link", ShareText.kindLabel("something_new"))
        val clock = { ms: Long -> "${ms / 1000}s" }
        assertEquals("12 songs", ShareText.detail("playlist", 0, 720_000, 12, "12 songs", clock))
        assertEquals("1 song", ShareText.detail("playlist", 0, 200_000, 1, null, clock))
        assertEquals("4 songs", ShareText.detail("playlist", 0, 1, null, "4 songs", clock))
        assertEquals("Playlist", ShareText.detail("playlist", 0, 1, null, null, clock))
        assertEquals("10s to 40s · 30 seconds", ShareText.detail("track", 10_000, 40_000, null, "Band", clock))
    }
}
