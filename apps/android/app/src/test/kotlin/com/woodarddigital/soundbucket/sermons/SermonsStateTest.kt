package com.woodarddigital.soundbucket.sermons

import com.woodarddigital.soundbucket.core.model.SermonSeriesRef
import com.woodarddigital.soundbucket.core.model.coverHashOf
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SermonsStateTest {
    @Test fun preachedOnReadsFullDatesMonthsAndYears() {
        assertEquals("March 10, 1985", preachedOnText("1985-03-10"))
        assertEquals("March 1985", preachedOnText("1985-03"))
        assertEquals("1985", preachedOnText("1985"))
        assertNull(preachedOnText(null))
        assertNull(preachedOnText("  "))
        // An odd value is shown as stored rather than hidden.
        assertEquals("sometime", preachedOnText("sometime"))
        assertEquals("1985-13-01", preachedOnText("1985-13-01"))
    }

    @Test fun seriesShowsItsPositionWhenKnown() {
        assertEquals("Romans", seriesText(SermonSeriesRef("s", "Romans")))
        assertEquals("Romans #3", seriesText(SermonSeriesRef("s", "Romans", 3.0)))
        assertEquals("Romans #3.5", seriesText(SermonSeriesRef("s", "Romans", 3.5)))
        assertNull(seriesText(null))
    }

    @Test fun rowTextJoinsWhatIsKnown() {
        val s = sermon("a", series = SermonSeriesRef("s", "Romans", 2.0))
        assertEquals("Pastor Example · Romans #2", s.byline())
        assertEquals("March 10, 1985 · 42m", s.meta())
        assertEquals("", sermon("b", preacher = null).byline())
        assertEquals("1985", sermonMeta("1985", null))
    }

    @Test fun progressViewFollowsTheProgress() {
        val none = sermonProgressView(2_520_000, null)
        assertFalse(none.started)
        assertEquals("Play", none.playLabel)
        assertEquals("Mark played", none.toggleLabel)

        val half = sermonProgressView(2_520_000, sermonProgress(1_260_000))
        assertTrue(half.started)
        assertEquals(50, half.percent)
        assertEquals("Resume", half.playLabel)
        assertEquals("21m left", half.left)

        val done = sermonProgressView(2_520_000, sermonProgress(2_520_000, played = true))
        assertTrue(done.played)
        assertFalse(done.started)
        assertEquals("Played", done.summary)
        assertEquals("Mark unplayed", done.toggleLabel)
        assertEquals(100, sermonPercent(sermonProgress(0, played = true)))
        assertFalse(sermonInProgress(sermonProgress(0)))
        assertTrue(sermonInProgress(sermonProgress(100_000)))
    }

    @Test fun coverHashComesFromTheCoverUrl() {
        assertEquals("abc", coverHashOf("/api/items/x/cover?size=thumb&v=abc"))
        assertNull(coverHashOf("/api/items/x/cover"))
        assertNull(coverHashOf(null))
    }
}
