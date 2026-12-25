package com.woodarddigital.soundbucket.shares

import com.woodarddigital.soundbucket.core.model.ShareLimits
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ShareRangeTest {
    private val limits = ShareLimits(enabled = true, minMs = 5_000, maxMusicMs = 60_000, maxSpokenMs = 300_000)
    private val min = 5_000L
    private val minute = 60_000L
    private fun track(duration: Long = 200_000, pos: Long? = null) = ShareRange.initial(duration, limits, ShareKind.Track, pos)
    private fun spoken(duration: Long, pos: Long? = null, kind: ShareKind = ShareKind.Episode) = ShareRange.initial(duration, limits, kind, pos)

    private fun ShareRange.assertValid() {
        assertTrue("length $lengthMs >= min", lengthMs >= minMs)
        assertTrue("length $lengthMs <= cap", lengthMs <= capMs)
        assertTrue("start $startMs within slider", startMs >= sliderStartMs)
        assertTrue("end $endMs within slider", endMs <= sliderEndMs)
        assertTrue(sliderEndMs <= durationMs)
    }

    // defaults

    @Test fun `a song starts at 0 and is 30 seconds long`() {
        val r = track()
        assertEquals(0L, r.startMs)
        assertEquals(30_000L, r.endMs)
    }

    @Test fun `spoken items default to 60 seconds`() {
        for (k in listOf(ShareKind.Episode, ShareKind.Book, ShareKind.Sermon)) {
            val r = spoken(3_600_000, kind = k)
            assertEquals(60_000L, r.lengthMs)
            assertEquals(0L, r.startMs)
        }
    }

    @Test fun `it starts at the player position when that item is loaded`() {
        val r = track(pos = 90_000)
        assertEquals(90_000L, r.startMs)
        assertEquals(120_000L, r.endMs)
    }

    @Test fun `a position too near the end moves the start earlier so the whole default fits`() {
        val r = track(duration = 200_000, pos = 195_000)
        assertEquals(170_000L, r.startMs)
        assertEquals(200_000L, r.endMs)
    }

    @Test fun `a position past the end or before the start is clamped`() {
        assertEquals(170_000L, track(200_000, 999_999).startMs)
        assertEquals(0L, track(200_000, -5).startMs)
    }

    @Test fun `an item shorter than the default length is selected whole`() {
        val r = track(duration = 20_000)
        assertEquals(0L, r.startMs)
        assertEquals(20_000L, r.endMs)
        assertTrue(r.shareable)
    }

    @Test fun `an item shorter than the minimum cannot be shared`() {
        val r = track(duration = 4_000)
        assertFalse(r.shareable)
        assertEquals(r, r.setStart(1_000))
        assertEquals(r, r.setEnd(3_000))
        assertEquals(r, r.startAt(1_000))
    }

    @Test fun `the default is cut to the cap when a server cap is lower`() {
        val tight = limits.copy(maxMusicMs = 20_000)
        val r = ShareRange.initial(200_000, tight, ShareKind.Track, null)
        assertEquals(20_000L, r.lengthMs)
    }

    // handles and pushing

    @Test fun `moving the start inside the selection shortens it`() {
        val r = track().setStart(10_000)
        assertEquals(10_000L, r.startMs)
        assertEquals(30_000L, r.endMs)
    }

    @Test fun `the start cannot come closer to the end than the minimum`() {
        val r = track().setStart(29_000)
        // The start pushes the end along rather than being refused.
        assertEquals(29_000L, r.startMs)
        assertEquals(29_000L + min, r.endMs)
        r.assertValid()
    }

    @Test fun `the end cannot come closer to the start than the minimum`() {
        val r = track(pos = 100_000).setEnd(101_000)
        assertEquals(min, r.lengthMs)
        assertEquals(101_000L, r.endMs)
        assertEquals(96_000L, r.startMs)
    }

    @Test fun `dragging the end past the cap pushes the start along`() {
        val r = track().setEnd(100_000)
        assertEquals(60_000L, r.lengthMs)
        assertEquals(100_000L, r.endMs)
        assertEquals(40_000L, r.startMs)
    }

    @Test fun `dragging the start back past the cap pushes the end back`() {
        val r = track(pos = 100_000).setStart(10_000)
        assertEquals(10_000L, r.startMs)
        assertEquals(70_000L, r.endMs)
    }

    @Test fun `handles stop at the ends of the item`() {
        val r = track(duration = 200_000)
        assertEquals(0L, r.setStart(-10_000).startMs)
        assertEquals(200_000L, r.setEnd(999_999).endMs)
        val atEnd = r.setEnd(200_000)
        assertEquals(200_000L, atEnd.endMs)
        assertEquals(140_000L, atEnd.startMs)
        atEnd.assertValid()
    }

    @Test fun `pushing the start to the very end leaves the minimum`() {
        val r = track(duration = 200_000).setStart(500_000)
        assertEquals(200_000L - min, r.startMs)
        assertEquals(200_000L, r.endMs)
    }

    @Test fun `the spoken cap is five minutes`() {
        val r = spoken(3_600_000).setEnd(1_000_000)
        assertEquals(300_000L, r.lengthMs)
        r.assertValid()
    }

    @Test fun `dragging snaps to whole seconds except the end of the item`() {
        val r = track(duration = 200_500)
        assertEquals(12_000L, r.dragStart(11_700f).startMs)
        assertEquals(41_000L, r.dragEnd(40_600f).endMs)
        assertEquals(200_500L, r.dragEnd(200_400f.coerceAtLeast(200_500f)).endMs)
    }

    // nudges

    @Test fun `nudges move a handle by 5 and 1 seconds either way`() {
        val r = track(pos = 100_000) // 100 to 130
        assertEquals(95_000L, r.nudgeStart(-5_000).startMs)
        assertEquals(99_000L, r.nudgeStart(-1_000).startMs)
        assertEquals(101_000L, r.nudgeStart(1_000).startMs)
        assertEquals(105_000L, r.nudgeStart(5_000).startMs)
        assertEquals(125_000L, r.nudgeEnd(-5_000).endMs)
        assertEquals(129_000L, r.nudgeEnd(-1_000).endMs)
        assertEquals(131_000L, r.nudgeEnd(1_000).endMs)
        assertEquals(135_000L, r.nudgeEnd(5_000).endMs)
    }

    @Test fun `a nudge at the cap pushes the other handle`() {
        val r = track(pos = 100_000).setEnd(160_000) // 100 to 160, at the cap
        val more = r.nudgeEnd(5_000)
        assertEquals(165_000L, more.endMs)
        assertEquals(105_000L, more.startMs)
        val earlier = r.nudgeStart(-5_000)
        assertEquals(95_000L, earlier.startMs)
        assertEquals(155_000L, earlier.endMs)
    }

    @Test fun `a nudge that cannot move anything changes nothing`() {
        val atStart = track()
        assertEquals(atStart, atStart.nudgeStart(-5_000))
        val atEnd = track(200_000).setEnd(200_000)
        assertEquals(atEnd, atEnd.nudgeEnd(1_000))
    }

    @Test fun `a nudge closer than the minimum pushes the other handle and stays valid`() {
        val r = track().setEnd(36_000) // 6 s to 36 s? start pushed: length cap not hit
        val n = r.nudgeStart(30_000)
        n.assertValid()
        assertTrue(n.startMs > r.startMs)
    }

    @Test fun `every sequence of random moves keeps the selection valid`() {
        val rnd = java.util.Random(7)
        for (kind in listOf(ShareKind.Track, ShareKind.Book)) {
            for (duration in listOf(20_000L, 61_000L, 200_000L, 600_000L, 601_000L, 3_600_000L, 40_000_000L)) {
                var r = ShareRange.initial(duration, limits, kind, rnd.nextInt(duration.toInt()).toLong())
                repeat(400) {
                    r = when (rnd.nextInt(6)) {
                        0 -> r.setStart(rnd.nextInt(duration.toInt() + 20_000).toLong() - 10_000)
                        1 -> r.setEnd(rnd.nextInt(duration.toInt() + 20_000).toLong() - 10_000)
                        2 -> r.nudgeStart(NudgeStepsMs.random(rnd))
                        3 -> r.nudgeEnd(NudgeStepsMs.random(rnd))
                        4 -> r.moveWindow(rnd.nextInt(duration.toInt() + 1_000_000).toLong() - 500_000)
                        else -> r.startAt(rnd.nextInt(duration.toInt()).toLong())
                    }
                    r.assertValid()
                }
            }
        }
    }

    private fun <T> List<T>.random(rnd: java.util.Random): T = this[rnd.nextInt(size)]

    // window

    @Test fun `an item up to ten minutes has no window and the slider spans all of it`() {
        val r = spoken(600_000)
        assertFalse(r.windowed)
        assertEquals(0L, r.sliderStartMs)
        assertEquals(600_000L, r.sliderEndMs)
        assertEquals(r, r.moveWindow(100_000))
    }

    @Test fun `a longer item is picked inside a ten minute window`() {
        val r = spoken(3_600_000)
        assertTrue(r.windowed)
        assertEquals(0L, r.sliderStartMs)
        assertEquals(600_000L, r.sliderEndMs)
    }

    @Test fun `a cap above ten minutes widens the window so a clip can reach it`() {
        val long = ShareLimits(enabled = true, minMs = 5_000, maxMusicMs = 600_000, maxSpokenMs = 7_200_000)
        // A 45-minute episode under a two-hour cap: one slider over all of it, and the whole thing can be picked.
        val ep = ShareRange.initial(2_700_000, long, ShareKind.Episode)
        assertFalse(ep.windowed)
        assertEquals(2_700_000L, ep.sliderEndMs)
        val all = ep.setStart(0).setEnd(2_700_000)
        assertEquals(0L, all.startMs)
        assertEquals(2_700_000L, all.endMs)
        all.assertValid()
        // An 11-hour audiobook: a two-hour window, and a two-hour clip that moves with it.
        val book = ShareRange.initial(39_600_000, long, ShareKind.Book)
        assertTrue(book.windowed)
        assertEquals(7_200_000L, book.sliderEndMs)
        val max = book.setEnd(7_200_000)
        assertEquals(7_200_000L, max.lengthMs)
        val moved = max.moveWindow(3_600_000)
        assertEquals(3_600_000L, moved.startMs)
        assertEquals(10_800_000L, moved.endMs)
        moved.assertValid()
        // A whole ten-minute song.
        val song = ShareRange.initial(600_000, long, ShareKind.Track).setEnd(600_000)
        assertEquals(600_000L, song.lengthMs)
        assertEquals("2 hours", ShareText.capText(7_200_000))
        assertEquals("1 hour 30 minutes", ShareText.capText(5_400_000))
        assertEquals("10 minutes", ShareText.capText(600_000))
    }

    @Test fun `handles cannot leave the window`() {
        val r = spoken(3_600_000)
        assertEquals(600_000L, r.setEnd(900_000).endMs)
        val moved = r.moveWindow(1_800_000)
        assertEquals(1_800_000L, moved.setStart(0).startMs)
        assertEquals(2_400_000L, moved.setEnd(3_500_000).endMs)
        moved.setEnd(3_500_000).assertValid()
    }

    @Test fun `moving the window moves the selection with it`() {
        val r = spoken(3_600_000, pos = 100_000) // 100 s to 160 s
        val moved = r.moveWindow(1_000_000)
        assertEquals(1_000_000L, moved.windowStartMs)
        assertEquals(1_100_000L, moved.startMs)
        assertEquals(1_160_000L, moved.endMs)
        assertEquals(r.lengthMs, moved.lengthMs)
        moved.assertValid()
    }

    @Test fun `the window stays inside the item`() {
        val r = spoken(3_600_000)
        assertEquals(0L, r.moveWindow(-50_000).windowStartMs)
        val end = r.moveWindow(9_000_000)
        assertEquals(3_000_000L, end.windowStartMs)
        assertEquals(3_600_000L, end.sliderEndMs)
        end.assertValid()
    }

    @Test fun `a window at the end of an item that is not a whole number of windows is cut at the item`() {
        val r = spoken(3_700_000).moveWindow(3_100_000)
        assertEquals(3_100_000L, r.windowStartMs)
        assertEquals(3_700_000L, r.sliderEndMs)
        r.assertValid()
    }

    @Test fun `a loaded item far from the start opens a window around its position`() {
        val r = spoken(7_200_000, pos = 5_000_000)
        assertEquals(5_000_000L, r.startMs)
        assertTrue(r.startMs >= r.windowStartMs && r.endMs <= r.windowStartMs + 600_000)
        r.assertValid()
    }

    @Test fun `start at current position keeps the length and shifts the window when needed`() {
        val r = spoken(7_200_000).startAt(4_000_000)
        assertEquals(4_000_000L, r.startMs)
        assertEquals(60_000L, r.lengthMs)
        assertTrue(r.endMs <= r.windowStartMs + 600_000 && r.startMs >= r.windowStartMs)
        r.assertValid()
        val late = track(200_000).startAt(199_000)
        assertEquals(170_000L, late.startMs)
        assertEquals(30_000L, late.lengthMs)
    }

    @Test fun `start at current position keeps a stretched selection's length`() {
        val r = track(pos = 10_000).setEnd(70_000) // 10 to 70
        val s = r.startAt(100_000)
        assertEquals(100_000L, s.startMs)
        assertEquals(160_000L, s.endMs)
    }
}
