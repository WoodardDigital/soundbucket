package com.woodarddigital.soundbucket.widget

import android.view.KeyEvent
import com.woodarddigital.soundbucket.core.model.EpisodeProgress
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ItemProgress
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.PersonRef
import com.woodarddigital.soundbucket.core.player.PlayKind
import com.woodarddigital.soundbucket.core.player.WidgetState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WidgetContentTest {
    private val book = ItemSummary(
        id = "b1", libraryId = "l", title = "Dune", authors = listOf(PersonRef("p", "Frank Herbert"), PersonRef("q", "Someone")),
        durationMs = 10_000, coverHash = "h", progress = ItemProgress(2_500, 10_000),
    )
    private val episode = EpisodeSummary(id = "e1", podcastId = "sh", podcastTitle = "The Show", libraryId = "l", title = "Ep 1", durationMs = 4_000, coverHash = "x", progress = EpisodeProgress(1_000, 4_000))

    @Test fun anActivePlayerStateWinsOverContinueListening() {
        val s = WidgetState(true, "Song", "Band", "al1", "c", 0.4f, true, "track")
        val c = WidgetContent.of(s, book)
        assertFalse(c.idle)
        assertEquals("Song", c.title)
        assertEquals("Band", c.subtitle)
        assertEquals("al1", c.coverId)
        assertEquals(0.4f, c.progress, 0f)
        assertTrue(c.playing)
        assertEquals(PlayKind.Track, c.kind)
    }

    @Test fun anIdlePlayerShowsTheBookToContinue() {
        val c = WidgetContent.of(WidgetState.Idle, book)
        assertTrue(c.idle)
        assertFalse(c.empty)
        assertEquals("Dune", c.title)
        assertEquals("Frank Herbert, Someone", c.subtitle)
        assertEquals("b1", c.coverId)
        assertEquals(0.25f, c.progress, 0.0001f)
        assertFalse(c.playing)
        assertEquals(PlayKind.Book, c.kind)
    }

    @Test fun anIdlePlayerShowsTheEpisodeToContinue() {
        val c = WidgetContent.of(WidgetState.Idle, episode)
        assertEquals("Ep 1", c.title)
        assertEquals("The Show", c.subtitle)
        assertEquals("sh", c.coverId)
        assertEquals(0.25f, c.progress, 0.0001f)
        assertEquals(PlayKind.Episode, c.kind)
    }

    @Test fun nothingToContinueIsAnEmptyIdleState() {
        val c = WidgetContent.of(WidgetState.Idle, null)
        assertTrue(c.idle)
        assertTrue(c.empty)
        assertEquals(WidgetContent.EMPTY_TITLE, c.title)
        assertEquals(null, c.coverId)
    }

    @Test fun aBookWithNoAuthorsSaysWhatItIs() {
        assertEquals(WidgetContent.IDLE_LABEL, WidgetContent.idle(book.copy(authors = emptyList())).subtitle)
    }

    @Test fun anUnknownDurationIsZeroProgressNotACrash() {
        assertEquals(0f, WidgetContent.idle(book.copy(progress = null, durationMs = 0)).progress, 0f)
        assertEquals(1f, WidgetContent.of(WidgetState(true, "t", progress = 7f), null).progress, 0f)
    }

    @Test fun skipMeansNextForSongsAndAJumpForSpokenAudio() {
        val song = WidgetContent.of(WidgetState(true, "S", kind = "track"), null)
        val spoken = WidgetContent.of(WidgetState(true, "B", kind = "book"), null)
        assertEquals(KeyEvent.KEYCODE_MEDIA_NEXT, WidgetKeys.skip(song))
        assertEquals(KeyEvent.KEYCODE_MEDIA_PREVIOUS, WidgetKeys.back(song))
        assertEquals(KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, WidgetKeys.skip(spoken))
        assertEquals(KeyEvent.KEYCODE_MEDIA_REWIND, WidgetKeys.back(spoken))
        assertEquals(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, WidgetKeys.playPause())
    }
}
