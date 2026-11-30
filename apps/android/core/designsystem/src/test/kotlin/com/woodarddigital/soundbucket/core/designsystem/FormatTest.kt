package com.woodarddigital.soundbucket.core.designsystem

import java.util.Locale
import org.junit.Test
import org.junit.Assert.assertEquals

class FormatTest {
    @Test fun durationUnits() {
        assertEquals("45s", formatDuration(45_000))
        assertEquals("0s", formatDuration(-5))
        assertEquals("42m", formatDuration(42 * 60_000L))
        assertEquals("1h 0m", formatDuration(3_600_000))
        assertEquals("11h 35m", formatDuration((11 * 3600 + 35 * 60 + 20) * 1000L))
    }

    @Test fun left() {
        assertEquals("6h 12m left", formatLeft((6 * 3600 + 12 * 60) * 1000L))
        assertEquals("0s left", formatLeft(-1000))
    }

    @Test fun clock() {
        assertEquals("0:00", formatClock(0))
        assertEquals("7:42", formatClock((7 * 60 + 42) * 1000L))
        assertEquals("1:02:03", formatClock((3600 + 2 * 60 + 3) * 1000L))
        assertEquals("3:07", formatTrackTime(187_900))
    }

    @Test fun spoken() {
        assertEquals("7 minutes 42 seconds", formatSpoken((7 * 60 + 42) * 1000L))
        assertEquals("1 hour 1 minute 1 second", formatSpoken(3_661_000))
        assertEquals("0 seconds", formatSpoken(0))
    }

    @Test fun percent() {
        assertEquals(0, formatPercent(10, 0))
        assertEquals(50, formatPercent(500, 1000))
        assertEquals(100, formatPercent(5000, 1000))
        assertEquals(0, formatPercent(-5, 1000))
        assertEquals("42%", percentText(42))
    }

    @Test fun bytes() {
        assertEquals("0 B", formatBytes(0))
        assertEquals("12 KB", formatBytes(12_000))
        assertEquals("340 MB", formatBytes(340_000_000))
        assertEquals("1.1 GB", formatBytes(1_100_000_000))
        assertEquals("999 B", formatBytes(999))
    }

    @Test fun ago() {
        val now = 1_000_000_000_000L
        assertEquals("just now", timeAgo(now - 30_000, now))
        assertEquals("5 min ago", timeAgo(now - 5 * 60_000L, now))
        assertEquals("3 h ago", timeAgo(now - 3 * 3_600_000L, now))
        assertEquals("2 d ago", timeAgo(now - 2 * 86_400_000L, now))
        assertEquals("just now", timeAgo(now + 10_000, now))
        // Older than 30 days: a date, not a relative phrase.
        val old = timeAgo(now - 40 * 86_400_000L, now, Locale.US)
        assert(old.contains("/")) { old }
    }

    @Test fun greetingByHour() {
        assertEquals("Good morning", greeting(0))
        assertEquals("Good morning", greeting(11))
        assertEquals("Good afternoon", greeting(12))
        assertEquals("Good afternoon", greeting(17))
        assertEquals("Good evening", greeting(18))
        assertEquals("Good evening", greeting(23))
    }

    @Test fun counts() {
        assertEquals("1 song", songCount(1))
        assertEquals("0 songs", songCount(0))
        assertEquals("12 songs", songCount(12))
        assertEquals("1 track", trackCount(1))
        assertEquals("9 tracks", trackCount(9))
        assertEquals("1 album", albumCount(1))
        assertEquals("3 albums", albumCount(3))
    }

    @Test fun albumLength() {
        assertEquals("45 sec", formatAlbumLength(45_000))
        assertEquals("47 min", formatAlbumLength(47 * 60_000L))
        assertEquals("1 hr 12 min", formatAlbumLength(72 * 60_000L))
        assertEquals("2 hr", formatAlbumLength(120 * 60_000L))
    }

    @Test fun words() {
        assertEquals("EP", albumTypeWord("ep"))
        assertEquals("Album", albumTypeWord(null))
        assertEquals("Album", albumTypeWord("album"))
        assertEquals("Release", albumTypeWord("other"))
        assertEquals("L", initialOf("  levi"))
        assertEquals("?", initialOf(null))
        assertEquals("?", initialOf("   "))
    }
}
