package com.woodarddigital.soundbucket.core.player

import android.os.Bundle
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.test.utils.StubPlayer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

private fun item(kind: PlayKind, title: String = "T", artist: String = "A", coverId: String = "c1", hash: String? = "h", durationMs: Long = 0): MediaItem =
    MediaItem.Builder().setMediaId("m").setMediaMetadata(
        MediaMetadata.Builder().setTitle(title).setArtist(artist).setExtras(
            Bundle().apply {
                putString(Extras.KIND, kind.wire)
                putString(Extras.COVER_ID, coverId)
                hash?.let { putString(Extras.COVER_HASH, it) }
                putLong(Extras.DURATION_MS, durationMs)
            },
        ).build(),
    ).build()

/** A player that only hands out its listener, so a test can fire events. The state itself comes from the test. */
private class FakeListenerPlayer : StubPlayer() {
    val listeners = mutableListOf<Player.Listener>()
    var item: MediaItem? = null
    var posMs = 0L
    var durMs = C.TIME_UNSET
    var playing = false
    override fun addListener(listener: Player.Listener) { listeners += listener }
    override fun removeListener(listener: Player.Listener) { listeners -= listener }
    fun fire(block: (Player.Listener) -> Unit) = listeners.toList().forEach(block)
    fun state() = WidgetState.of(item, posMs, durMs, playing)
}

@RunWith(RobolectricTestRunner::class)
class WidgetStateTest {
    @Test fun noItemIsIdle() {
        assertEquals(WidgetState.Idle, WidgetState.of(null, 0, 0, false))
        assertFalse(WidgetState.Idle.active)
    }

    @Test fun anItemMapsTitleSubtitleCoverKindAndProgress() {
        val s = WidgetState.of(item(PlayKind.Book, "Dune", "Frank Herbert", "b1", "hh"), 2_500, 10_000, playing = true)
        assertEquals(WidgetState(true, "Dune", "Frank Herbert", "b1", "hh", 0.25f, true, "book"), s)
    }

    @Test fun progressUsesTheItemsDurationWhenThePlayerDoesNotKnowIt() {
        val s = WidgetState.of(item(PlayKind.Track, durationMs = 4_000), 1_000, C.TIME_UNSET, false)
        assertEquals(0.25f, s.progress, 0.0001f)
        assertEquals(0f, WidgetState.of(item(PlayKind.Track), 1_000, C.TIME_UNSET, false).progress, 0f)
    }

    @Test fun progressIsClampedToZeroAndOne() {
        assertEquals(1f, WidgetState.of(item(PlayKind.Episode), 99_000, 10_000, false).progress, 0f)
        assertEquals(0f, WidgetState.of(item(PlayKind.Episode), -5, 10_000, false).progress, 0f)
    }

    @Test fun jsonRoundTripsAndJunkIsIdle() {
        val s = WidgetState(true, "A \"quoted\" title", "x", null, null, 0.5f, true, "track")
        assertEquals(s, WidgetState.fromJson(s.toJson()))
        assertEquals(WidgetState.Idle, WidgetState.fromJson("not json"))
        assertEquals(WidgetState.Idle, WidgetState.fromJson(null))
        assertEquals(WidgetState.Idle, WidgetState.fromJson(""))
    }

    @Test fun pusherSendsOnStateChangesFoldsBurstsAndSkipsRepeats() {
        val p = FakeListenerPlayer()
        val pushed = mutableListOf<WidgetState>()
        val queue = ArrayDeque<Runnable>()
        val pusher = WidgetPusher(p, { setOf(WidgetStateSink { pushed += it }) }, { queue.addLast(it) }, p::state)
        pusher.attach()
        queue.removeFirst().run()
        assertEquals(listOf(WidgetState.Idle), pushed)

        // A new item, then buffering, then playing: one push with the final state.
        p.item = item(PlayKind.Track, "Song"); p.durMs = 1000; p.playing = true
        p.fire { it.onMediaItemTransition(p.item, Player.MEDIA_ITEM_TRANSITION_REASON_PLAYLIST_CHANGED) }
        p.fire { it.onPlaybackStateChanged(Player.STATE_BUFFERING) }
        p.fire { it.onIsPlayingChanged(true) }
        assertEquals("one pending run for three events", 1, queue.size)
        queue.removeFirst().run()
        assertEquals(2, pushed.size)
        assertTrue(pushed.last().playing)
        assertEquals("Song", pushed.last().title)

        // The same state again is not pushed.
        p.fire { it.onIsPlayingChanged(true) }
        queue.removeFirst().run()
        assertEquals(2, pushed.size)

        // A pause is pushed; a seek is pushed.
        p.playing = false
        p.fire { it.onIsPlayingChanged(false) }
        queue.removeFirst().run()
        assertFalse(pushed.last().playing)
        p.posMs = 500
        val pos = Player.PositionInfo(null, 0, null, null, 0, 0, 0, -1, -1)
        p.fire { it.onPositionDiscontinuity(pos, pos, Player.DISCONTINUITY_REASON_SEEK) }
        queue.removeFirst().run()
        assertEquals(0.5f, pushed.last().progress, 0.0001f)

        // A discontinuity that is just playback moving on is ignored.
        p.fire { it.onPositionDiscontinuity(pos, pos, Player.DISCONTINUITY_REASON_AUTO_TRANSITION) }
        assertTrue(queue.isEmpty())

        pusher.release()
        assertEquals(WidgetState.Idle, pushed.last())
        assertTrue("listener removed", p.listeners.isEmpty())
    }

    @Test fun pusherWithNoSinkDoesNothing() {
        val p = FakeListenerPlayer()
        val queue = ArrayDeque<Runnable>()
        val pusher = WidgetPusher(p, { emptySet() }, { queue.addLast(it) }, p::state)
        pusher.attach()
        queue.removeFirst().run()
        pusher.release()
    }
}
