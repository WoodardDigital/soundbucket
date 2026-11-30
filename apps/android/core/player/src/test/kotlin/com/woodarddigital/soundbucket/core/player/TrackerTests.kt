package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.model.TargetType
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class FakeHost : ProgressHost {
    override var isPlaying = false
    override var positionMs = 0L
    override var durationMs = 3_600_000L
}

@OptIn(ExperimentalCoroutinesApi::class)
class ProgressTrackerTest {
    private val scope = TestScope(StandardTestDispatcher())
    private val outbox = FakeOutbox()
    private val host = FakeHost()
    private val tracker = ProgressTracker(scope, scope, outbox, host, now = { scope.currentTime })

    private fun play() {
        host.isPlaying = true
        tracker.onPlayingChanged(true)
    }

    private fun pause() {
        tracker.onPlayingChanged(false, flush = true)
        host.isPlaying = false
    }

    @Test fun savesToTheOutboxEvery15sWhilePlayingWithoutAFlushRequest() {
        tracker.begin(SpokenTarget(TargetType.BOOK, "b1", streamed = true), 0)
        play()
        scope.advanceTimeBy(14_999); scope.runCurrent()
        assertEquals(0, outbox.progress.size)
        host.positionMs = 15_000
        scope.advanceTimeBy(1); scope.runCurrent()
        assertEquals(1, outbox.progress.size)
        val w = outbox.progress.single()
        assertEquals(15_000, w.positionMs)
        assertEquals(15_000L, w.listenedMs)
        assertEquals(true, w.streamed)
        assertFalse(w.requestFlush)
        assertFalse(w.isFinished)
    }

    @Test fun requestsAFlushEveryTwoMinutes() {
        tracker.begin(SpokenTarget(TargetType.BOOK, "b1", streamed = true), 0)
        play()
        scope.advanceTimeBy(120_000); scope.runCurrent()
        val flushes = outbox.progress.map { it.requestFlush }
        assertEquals(8, flushes.size) // one save per 15 s
        assertEquals(listOf(false, false, false, false, false, false, false, true), flushes)
    }

    @Test fun pauseSavesAndFlushesWithTheListenedTimeSinceTheLastWrite() {
        tracker.begin(SpokenTarget(TargetType.EPISODE, "e1", streamed = false), 1_000)
        play()
        scope.advanceTimeBy(20_000); scope.runCurrent() // one 15 s save at t=15 s
        host.positionMs = 21_000
        pause()
        scope.runCurrent()
        val last = outbox.progress.last()
        assertEquals(TargetType.EPISODE, last.targetType)
        assertEquals(21_000, last.positionMs)
        assertEquals(5_000L, last.listenedMs) // 15 s -> 20 s
        assertEquals(false, last.streamed)
        assertTrue(last.requestFlush)
    }

    @Test fun noTimersRunWhilePaused() {
        tracker.begin(SpokenTarget(TargetType.BOOK, "b1", streamed = true), 0)
        play()
        pause()
        scope.runCurrent()
        val n = outbox.progress.size
        scope.advanceTimeBy(10 * 60_000); scope.runCurrent()
        assertEquals(n, outbox.progress.size)
    }

    @Test fun aSeekSavesAtOnceWithoutFlush() {
        tracker.begin(SpokenTarget(TargetType.BOOK, "b1", streamed = true), 0)
        host.positionMs = 500_000
        tracker.onSeek()
        scope.runCurrent()
        val w = outbox.progress.single()
        assertEquals(500_000, w.positionMs)
        assertNull(w.listenedMs)
        assertFalse(w.requestFlush)
    }

    @Test fun aLoadedButNeverPlayedBookWritesNothing() {
        tracker.begin(SpokenTarget(TargetType.BOOK, "b1", streamed = true), 100_000)
        host.positionMs = 100_300
        tracker.stop()
        scope.runCurrent()
        assertTrue(outbox.progress.isEmpty())
    }

    @Test fun nothingIsWrittenWhileTheLengthIsUnknown() {
        host.durationMs = 0
        tracker.begin(SpokenTarget(TargetType.EPISODE, "e1", streamed = true), 0)
        play()
        scope.advanceTimeBy(30_000); scope.runCurrent()
        pause()
        scope.runCurrent()
        assertTrue(outbox.progress.isEmpty())
    }

    @Test fun finishedWithin30sOfTheEndAndTheEndWritesTheFullDuration() {
        tracker.begin(SpokenTarget(TargetType.BOOK, "b1", streamed = true), 0)
        play()
        host.positionMs = 3_580_000
        scope.advanceTimeBy(15_000); scope.runCurrent()
        assertTrue(outbox.progress.last().isFinished)
        host.positionMs = 3_600_000
        tracker.onEnded()
        scope.runCurrent()
        assertEquals(3_600_000, outbox.progress.last().positionMs)
        assertTrue(outbox.progress.last().requestFlush)
    }

    @Test fun seekingBackFlipsFinishedOff() {
        tracker.begin(SpokenTarget(TargetType.BOOK, "b1", streamed = true), 3_590_000)
        host.positionMs = 3_590_000
        play()
        scope.advanceTimeBy(1_000)
        pause()
        host.positionMs = 1_000_000
        tracker.onSeek()
        scope.runCurrent()
        assertEquals(listOf(true, false), outbox.progress.map { it.isFinished }.takeLast(2))
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class PlayTrackerTest {
    private val scope = TestScope(StandardTestDispatcher())
    private val outbox = FakeOutbox()
    private var t = 1_000_000L
    private val tracker = PlayTracker(scope, outbox, now = { t })

    private fun listen(ms: Long) { t += ms }

    @Test fun recordsAPlayAfter30SecondsOfListening() {
        tracker.begin("t1", 240_000, PlayContext.of("album", "al1"), streamed = true, playing = true)
        listen(30_000)
        tracker.finish()
        scope.runCurrent()
        val p = outbox.plays.single()
        assertEquals("t1", p.trackId)
        assertEquals("album", p.contextType)
        assertEquals("al1", p.contextId)
        assertEquals(30_000, p.listenedMs)
        assertEquals(1_000_000, p.startedAt)
        assertEquals(true, p.streamed)
    }

    @Test fun lessThanThatIsNotAPlay() {
        tracker.begin("t1", 240_000, PlayContext.None, streamed = true, playing = true)
        listen(29_999)
        tracker.finish()
        scope.runCurrent()
        assertTrue(outbox.plays.isEmpty())
    }

    @Test fun aShortTrackNeedsOnlyHalfOfItself() {
        tracker.begin("t1", 20_000, PlayContext.None, streamed = false, playing = true)
        listen(10_000)
        tracker.finish()
        scope.runCurrent()
        assertEquals(1, outbox.plays.size)
        assertEquals(false, outbox.plays.single().streamed)
    }

    @Test fun theServersPlayMinSecondsRaisesTheBar() {
        tracker.minPlayMs = 60_000
        tracker.begin("t1", 240_000, PlayContext.None, streamed = true, playing = true)
        listen(45_000)
        tracker.finish()
        scope.runCurrent()
        assertTrue(outbox.plays.isEmpty())
        tracker.begin("t2", 240_000, PlayContext.None, streamed = true, playing = true)
        listen(60_000)
        tracker.begin("t3", 240_000, PlayContext.None, streamed = true, playing = true) // closes t2
        scope.runCurrent()
        assertEquals(listOf("t2"), outbox.plays.map { it.trackId })
    }

    @Test fun pausedTimeDoesNotCount() {
        tracker.begin("t1", 240_000, PlayContext.None, streamed = true, playing = true)
        listen(20_000)
        tracker.onPlayingChanged(false)
        listen(600_000)
        tracker.onPlayingChanged(true)
        listen(5_000)
        tracker.finish()
        scope.runCurrent()
        assertTrue(outbox.plays.isEmpty())
    }

    @Test fun genreAndSearchQueuesHaveNoHistoryContext() {
        assertEquals(PlayContext.None, PlayContext.of("genre", "g"))
        assertEquals(PlayContext("liked", "liked"), PlayContext.of("liked", null))
        assertEquals(PlayContext.None, QueueContext("album", "a", "x", virtual = true).playContext)
    }
}
