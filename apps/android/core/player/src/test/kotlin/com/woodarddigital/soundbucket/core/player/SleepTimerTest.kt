package com.woodarddigital.soundbucket.core.player

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SleepTimerTest {
    private val scope = TestScope(StandardTestDispatcher())

    private inner class Host : SleepHost {
        override var isPlaying = true
        var base = 0L
        var t0 = 0L
        override val positionMs: Long get() = if (isPlaying) base + ((scope.currentTime - t0) * speed).toLong() else base
        override var speed = 1f
        override var volume = 1f
        var paused = false
        val volumes = mutableListOf<Float>()
        override fun pause() { paused = true; isPlaying = false }
    }

    private val host = Host()
    private var chapterEnd: Long? = null
    private val timer = SleepTimer(scope, host, { chapterEnd }, now = { scope.currentTime })

    @Test fun timedFiresAfterTheDurationOfPlayingThenFadesOverTwoSeconds() {
        timer.set(SleepMode.Minutes(15))
        scope.advanceTimeBy(15 * 60_000 - 1); scope.runCurrent()
        assertFalse(host.paused)
        assertEquals(1f, host.volume, 0f)
        scope.advanceTimeBy(1); scope.runCurrent()
        assertEquals(0.95f, host.volume, 0.001f) // first fade step
        scope.advanceTimeBy(1_000); scope.runCurrent()
        assertEquals(0.45f, host.volume, 0.01f) // half way
        assertFalse(host.paused)
        scope.advanceTimeBy(1_000); scope.runCurrent()
        assertTrue(host.paused)
        assertEquals(1f, host.volume, 0f) // restored
        assertEquals(SleepMode.Off, timer.state.value.mode)
    }

    @Test fun onlyPlayingTimeCounts() {
        timer.set(SleepMode.Minutes(15))
        scope.advanceTimeBy(10 * 60_000); scope.runCurrent()
        host.isPlaying = false; timer.onPlayingChanged(false)
        scope.advanceTimeBy(60 * 60_000); scope.runCurrent() // paused for an hour
        assertFalse(host.paused)
        assertEquals(5 * 60_000L, timer.state.value.remainingMs)
        host.isPlaying = true; timer.onPlayingChanged(true)
        scope.advanceTimeBy(5 * 60_000 + 2_000); scope.runCurrent()
        assertTrue(host.paused)
    }

    @Test fun endOfChapterFiresJustBeforeTheChapterEnds() {
        chapterEnd = 600_000
        host.base = 540_000
        timer.set(SleepMode.EndOfChapter)
        // 60 s left minus the 250 ms margin
        scope.advanceTimeBy(59_749); scope.runCurrent()
        assertEquals(1f, host.volume, 0f)
        scope.advanceTimeBy(1); scope.runCurrent()
        assertTrue(host.volume < 1f)
        scope.advanceTimeBy(2_000); scope.runCurrent()
        assertTrue(host.paused)
    }

    @Test fun endOfChapterAccountsForSpeedAndSeeks() {
        chapterEnd = 600_000
        host.base = 0
        host.speed = 2f
        timer.set(SleepMode.EndOfChapter)
        // a seek close to the end replaces the long wait
        host.base = 590_000
        host.t0 = scope.currentTime
        timer.onPositionChanged()
        scope.advanceTimeBy(4_875); scope.runCurrent() // (600000-250-590000)/2
        assertTrue(host.volume < 1f)
    }

    @Test fun endOfChapterWithoutChaptersIsThirtyMinutes() {
        chapterEnd = null
        timer.set(SleepMode.EndOfChapter)
        scope.advanceTimeBy(30 * 60_000 - 1); scope.runCurrent()
        assertEquals(1f, host.volume, 0f)
        scope.advanceTimeBy(1); scope.runCurrent()
        assertTrue(host.volume < 1f)
    }

    @Test fun cancelStopsEverything() {
        timer.set(SleepMode.Minutes(1))
        timer.cancel()
        scope.advanceTimeBy(10 * 60_000); scope.runCurrent()
        assertFalse(host.paused)
        assertEquals(SleepMode.Off, timer.state.value.mode)
    }
}
