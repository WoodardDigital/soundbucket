package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.data.CachedSegments
import com.woodarddigital.soundbucket.core.model.EpisodeSegment
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.CoroutineScope
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** A player that is only a position: [advanceTo] plays forward and fires what it passes, [seekTo] jumps. */
private class FakeSkipHost(override var durationMs: Long = 600_000) : SkipHost {
    override var positionMs = 0L
    val seeks = mutableListOf<Long>()
    var onSeek: (Long) -> Unit = {}
    private class Entry(val at: Long, val run: () -> Unit, var live: Boolean = true)
    private val entries = mutableListOf<Entry>()

    override fun seekTo(positionMs: Long) {
        seeks += positionMs
        this.positionMs = positionMs
        onSeek(positionMs)
    }

    override fun scheduleAt(positionMs: Long, onReached: () -> Unit): SkipHost.Cancellable {
        val e = Entry(positionMs, onReached)
        entries += e
        return SkipHost.Cancellable { e.live = false }
    }

    /** Normal playback up to [ms]: messages between the old and new position are delivered, in order. */
    fun advanceTo(ms: Long) {
        val from = positionMs
        entries.filter { it.live && it.at > from && it.at <= ms }.sortedBy { it.at }.forEach {
            positionMs = it.at
            it.run()
            if (positionMs > ms) return
        }
        if (positionMs < ms) positionMs = ms
    }

    /** A person's seek: the player reports a discontinuity. */
    fun userSeek(ms: Long) = seekTo(ms)
}

@OptIn(ExperimentalCoroutinesApi::class)
class SegmentSkipperTest {
    private val scope = TestScope(StandardTestDispatcher())
    private val host = FakeSkipHost()
    private var state = SkipUiState()
    private val skipper = SegmentSkipper(host, CoroutineScope(scope.coroutineContext), { state = it }, undoMs = 5_000)

    init {
        host.onSeek = { skipper.onSeek(it) }
    }

    private fun seg(id: String, start: Long, end: Long, action: String = "auto", category: String = "sponsor") =
        EpisodeSegment(id, start, end, category, action = action)

    private fun load(vararg segs: EpisodeSegment) {
        skipper.load("ep1", 600_000)
        skipper.setSegments("ep1", segs.toList(), 600_000)
    }

    @Test fun autoSegmentIsSkippedWhenPlaybackReachesItAndUndoIsOffered() {
        load(seg("s1", 100_000, 130_000))
        host.advanceTo(99_000)
        assertTrue(host.seeks.isEmpty())
        host.advanceTo(101_000)
        assertEquals(listOf(130_000L), host.seeks)
        assertEquals(130_000L, host.positionMs)
        assertEquals("s1", state.undo?.segmentId)
        assertEquals("sponsor", state.undo?.category)
        assertNull(state.active)
    }

    @Test fun undoGoesBackToTheStartAndLetsTheSegmentPlay() {
        load(seg("s1", 100_000, 130_000))
        host.advanceTo(101_000)
        skipper.undoLast()
        assertEquals(100_000L, host.positionMs)
        assertNull(state.undo)
        // Allowed for the rest of this playback: playing on does not skip it again, and the button shows meanwhile.
        assertEquals("s1", state.active?.segmentId)
        host.advanceTo(120_000)
        assertEquals(listOf(130_000L, 100_000L), host.seeks)
    }

    @Test fun theUndoLastsFiveSeconds() {
        load(seg("s1", 100_000, 130_000))
        host.advanceTo(101_000)
        assertNotNull(state.undo)
        scope.advanceTimeBy(4_900)
        scope.testScheduler.runCurrent()
        assertNotNull(state.undo)
        scope.advanceTimeBy(200)
        scope.testScheduler.runCurrent()
        assertNull(state.undo)
    }

    @Test fun seekingIntoAnAutoSegmentDoesNotSkipItButTheButtonShows() {
        load(seg("s1", 100_000, 130_000))
        host.userSeek(110_000)
        assertTrue("a person's seek is not undone", host.seeks == listOf(110_000L))
        assertEquals("s1", state.active?.segmentId)
        host.advanceTo(125_000)
        assertEquals(listOf(110_000L), host.seeks)
        // Leaving it ends the button, and the next time playback reaches it, it skips again.
        host.advanceTo(131_000)
        assertNull(state.active)
        host.userSeek(90_000)
        host.advanceTo(101_000)
        assertEquals(130_000L, host.positionMs)
    }

    @Test fun buttonSegmentsNeverSkipOnTheirOwnAndShowTheButtonInside() {
        load(seg("b1", 50_000, 80_000, action = "button", category = "intro"))
        host.advanceTo(51_000)
        assertTrue(host.seeks.isEmpty())
        assertEquals("b1", state.active?.segmentId)
        assertEquals("intro", state.active?.category)
        skipper.skipActive()
        assertEquals(listOf(80_000L), host.seeks)
        assertNull(state.active)
        assertNull("the undo is for automatic skips", state.undo)
    }

    @Test fun theButtonGoesAwayWhenPlaybackLeavesTheSegment() {
        load(seg("b1", 50_000, 80_000, action = "button"))
        host.advanceTo(51_000)
        assertNotNull(state.active)
        host.advanceTo(81_000)
        assertNull(state.active)
    }

    @Test fun aSegmentNearTheEndSeeksToTheEndOfTheEpisode() {
        load(seg("o1", 590_000, 599_500, category = "outro"))
        host.advanceTo(591_000)
        assertEquals(listOf(600_000L), host.seeks)
    }

    @Test fun rangesThatArriveLateSkipWhenPlaybackIsAlreadyInside() {
        skipper.load("ep1", 600_000)
        host.positionMs = 2_000
        skipper.setSegments("ep1", listOf(seg("i1", 0, 20_000, category = "intro")), 600_000)
        assertEquals(listOf(20_000L), host.seeks)
    }

    @Test fun rangesThatArriveAfterAPersonSeekedIntoThemAreNotSkipped() {
        skipper.load("ep1", 600_000)
        host.userSeek(10_000)
        skipper.setSegments("ep1", listOf(seg("i1", 0, 20_000)), 600_000)
        assertEquals(listOf(10_000L), host.seeks)
        assertEquals("i1", state.active?.segmentId)
    }

    @Test fun segmentsForAnotherEpisodeAreIgnored() {
        skipper.load("ep1", 600_000)
        skipper.setSegments("ep2", listOf(seg("s1", 0, 20_000)), 600_000)
        host.advanceTo(10_000)
        assertTrue(host.seeks.isEmpty())
    }

    @Test fun aFlaggedSegmentThatDisappearsFromTheListStopsSkipping() {
        load(seg("s1", 100_000, 130_000), seg("s2", 200_000, 230_000))
        skipper.setSegments("ep1", listOf(seg("s2", 200_000, 230_000)), 600_000)
        host.advanceTo(101_000)
        assertTrue(host.seeks.isEmpty())
        host.advanceTo(201_000)
        assertEquals(listOf(230_000L), host.seeks)
    }

    @Test fun clearForgetsEverything() {
        load(seg("s1", 100_000, 130_000))
        skipper.clear()
        host.advanceTo(101_000)
        assertTrue(host.seeks.isEmpty())
        assertEquals(SkipUiState(), state)
    }

    @Test fun offSegmentsAndEmptyRangesAreNeverUsed() {
        load(seg("x", 10_000, 20_000, action = "off"), seg("y", 30_000, 30_000))
        host.advanceTo(40_000)
        assertTrue(host.seeks.isEmpty())
    }

    @Test fun usableSegmentsOnlyApplyToTheirOwnFile() {
        val s = listOf(seg("s1", 1, 2))
        val cached = CachedSegments(fileId = "f1", segments = s)
        assertEquals(s, cached.usable(playingDownloaded = false))
        // A download that has no record of its file (older than this feature) gets nothing.
        assertTrue(cached.usable(playingDownloaded = true).isEmpty())
        assertEquals(s, cached.copy(downloadedFileId = "f1").usable(true))
        // The copy on the server changed after the download: the old file's ranges do not fit it.
        assertTrue(cached.copy(fileId = "f2", downloadedFileId = "f1").usable(true).isEmpty())
        assertTrue(CachedSegments(fileId = null, segments = s).usable(false).isEmpty())
    }
}
