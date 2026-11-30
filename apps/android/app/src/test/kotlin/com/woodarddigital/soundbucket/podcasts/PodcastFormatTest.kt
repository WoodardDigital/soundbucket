package com.woodarddigital.soundbucket.podcasts

import com.woodarddigital.soundbucket.core.model.EpisodeProgress
import java.time.ZoneId
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PodcastFormatTest {
    private val utc = ZoneId.of("UTC")

    @Test fun badgeIsHiddenAtZeroAndCapsAt99() {
        assertNull(badgeText(0))
        assertNull(badgeText(-3))
        assertEquals("1", badgeText(1))
        assertEquals("99", badgeText(99))
        assertEquals("99+", badgeText(100))
        assertEquals("99+", badgeText(4000))
    }

    @Test fun badgeLabelPluralises() {
        assertEquals("1 unplayed episode", badgeLabel(1))
        assertEquals("3 unplayed episodes", badgeLabel(3))
    }

    @Test fun feedErrorReasonMapsKnownCodes() {
        assertEquals("the feed couldn't be reached", feedErrorReason("feed_unreachable"))
        assertEquals("the address is no longer allowed", feedErrorReason("feed_url_blocked"))
        assertEquals("it stopped being a podcast feed", feedErrorReason("not_a_feed"))
        assertEquals("the feed is too large", feedErrorReason("feed_too_large"))
        assertEquals("the request timed out", feedErrorReason("timeout"))
        assertEquals("the server returned an error", feedErrorReason("bad_status"))
    }

    @Test fun feedErrorReasonReadsTheCodeBeforeAColonOrSpace() {
        assertEquals("the feed couldn't be reached", feedErrorReason("feed_unreachable: connect ETIMEDOUT"))
        assertEquals("the request timed out", feedErrorReason("timeout after 10s"))
    }

    @Test fun feedErrorReasonFallsBackToTheFirst80Characters() {
        assertEquals("unknown error", feedErrorReason(null))
        assertEquals("unknown error", feedErrorReason(""))
        assertEquals("weird thing", feedErrorReason("weird thing"))
        val long = "x".repeat(200)
        assertEquals("x".repeat(80), feedErrorReason(long))
    }

    @Test fun relativeDayUsesCalendarDays() {
        val now = 1_795_348_800_000L // 2026-11-22 12:00 UTC
        fun at(daysAgo: Long, hour: Long = 1) = now - daysAgo * DAY - 11 * HOUR + hour * HOUR
        assertEquals("Today", relativeDay(now - 11 * HOUR, now, utc))
        assertEquals("Yesterday", relativeDay(now - DAY, now, utc))
        // 00:30 yesterday is 11.5 hours earlier than noon but still "Yesterday", not "Today".
        assertEquals("Yesterday", relativeDay(now - 12 * HOUR - 30 * 60_000L, now, utc))
        assertEquals("3 days ago", relativeDay(at(3), now, utc))
        assertEquals("6 days ago", relativeDay(at(6), now, utc))
        assertEquals("Last week", relativeDay(at(7), now, utc))
        assertEquals("Last week", relativeDay(at(13), now, utc))
        assertEquals("2 weeks ago", relativeDay(at(14), now, utc))
        assertEquals("4 weeks ago", relativeDay(at(30), now, utc))
        assertEquals("Oct 22, 2026", relativeDay(at(31), now, utc, Locale.US))
    }

    @Test fun metaLineVariants() {
        val now = 1_795_348_800_000L
        val fresh = episode("a", pubDate = now - 2 * HOUR, durationMs = 46 * 60_000L)
        assertEquals("Today · 46 min", episodeMeta(fresh, now = now, zone = utc))
        assertEquals("Show p1 · Today · 46 min", episodeMeta(fresh, withShow = true, now = now, zone = utc))

        val half = fresh.copy(progress = EpisodeProgress(positionMs = 18 * 60_000L, durationMs = 46 * 60_000L))
        assertEquals("28 min left · 39%", episodeMeta(half, now = now, zone = utc))

        val third = fresh.copy(durationMs = 40 * 60_000L, progress = EpisodeProgress(12 * 60_000L, 40 * 60_000L))
        assertEquals("28 min left · 30%", episodeMeta(third, now = now, zone = utc))

        val played = fresh.copy(pubDate = now - 8 * DAY, durationMs = 52 * 60_000L, progress = EpisodeProgress(52 * 60_000L, 52 * 60_000L, isFinished = true))
        assertEquals("Last week · 52 min · Played", episodeMeta(played, now = now, zone = utc))

        val noDuration = fresh.copy(durationMs = null)
        assertEquals("Today", episodeMeta(noDuration, now = now, zone = utc))
    }

    @Test fun progressHelpers() {
        val e = episode("a")
        assertEquals(0, episodeProgressPct(e))
        assertEquals(false, isPlayed(e))
        assertEquals(false, isInProgress(e))
        val started = e.copy(progress = EpisodeProgress(1, 4))
        assertEquals(true, isInProgress(started))
        assertEquals(25, episodeProgressPct(started))
        val zero = e.copy(progress = EpisodeProgress(0, 4))
        assertEquals(false, isInProgress(zero))
        val done = e.copy(progress = EpisodeProgress(4, 4, isFinished = true))
        assertEquals(true, isPlayed(done))
        assertEquals(100, episodeProgressPct(done))
    }

    @Test fun coverRetryScheduleIsBounded() {
        assertEquals(listOf(3_000L, 6_000L, 12_000L, 24_000L), COVER_RETRY_DELAYS_MS)
    }
}
