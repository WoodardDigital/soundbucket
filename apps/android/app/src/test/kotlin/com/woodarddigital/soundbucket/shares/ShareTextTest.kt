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
}
