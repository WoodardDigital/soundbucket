package com.woodarddigital.soundbucket.player

import com.woodarddigital.soundbucket.core.model.Chapter
import com.woodarddigital.soundbucket.core.player.AutoplayBanner
import com.woodarddigital.soundbucket.core.player.BookTimeline
import com.woodarddigital.soundbucket.core.player.NoopPlayerClient
import com.woodarddigital.soundbucket.core.player.PlayKind
import com.woodarddigital.soundbucket.core.player.PlayerClient
import com.woodarddigital.soundbucket.core.player.PlayerState
import com.woodarddigital.soundbucket.core.player.QueueContext
import com.woodarddigital.soundbucket.core.player.QueueEntry
import com.woodarddigital.soundbucket.core.player.RepeatChoice
import com.woodarddigital.soundbucket.core.player.SleepMode
import com.woodarddigital.soundbucket.core.player.SleepState
import com.woodarddigital.soundbucket.core.player.TimelineFile

/** A client that does nothing but remember what the UI asked for. */
open class RecordingPlayerClient : PlayerClient by NoopPlayerClient {
    val calls = mutableListOf<String>()
    override fun toggle() { calls += "toggle" }
    override fun skipBack() { calls += "skipBack" }
    override fun skipForward() { calls += "skipForward" }
    override fun previousChapter() { calls += "previousChapter" }
    override fun nextChapter() { calls += "nextChapter" }
    override fun next() { calls += "next" }
    override fun previous() { calls += "previous" }
    override fun seekTo(positionMs: Long) { calls += "seekTo:$positionMs" }
    override fun toggleShuffle() { calls += "shuffle" }
    override fun cycleRepeat() { calls += "repeat" }
    override fun retry() { calls += "retry" }
    override fun jumpTo(queueIndex: Int) { calls += "jumpTo:$queueIndex" }
    override fun playNext(tracks: List<com.woodarddigital.soundbucket.core.model.TrackSummary>) { calls += "playNext:" + tracks.joinToString(",") { it.id } }
    override fun addToQueue(tracks: List<com.woodarddigital.soundbucket.core.model.TrackSummary>) { calls += "addToQueue:" + tracks.joinToString(",") { it.id } }
    override fun startRadio(seed: com.woodarddigital.soundbucket.core.model.RadioSeed) { calls += "radio:${seed.type}:${seed.id ?: ""}" }
    override fun stopAutoplay() { calls += "stopAutoplay" }
}

object PlayerFixtures {
    val chapters = listOf(
        Chapter(0, 0, 1_200_000, "Chapter 1"),
        Chapter(1, 1_200_000, 2_400_000, "Chapter 2"),
        Chapter(2, 2_400_000, 3_600_000, "Chapter 3"),
    )
    val timeline = BookTimeline(
        listOf(TimelineFile("f1", 0, 1_800_000), TimelineFile("f2", 1_800_000, 1_800_000)),
        chapters,
    )

    /** Pride and Prejudice, 1h long, 7:42 into the second chapter. */
    const val BOOK_POSITION = 1_200_000L + 462_000L

    val book = PlayerState(
        connected = true,
        kind = PlayKind.Book,
        mediaId = "b1",
        title = "Pride and Prejudice",
        subtitle = "Jane Austen",
        coverId = "b1",
        isPlaying = true,
        durationMs = 3_600_000,
        speed = 1.25f,
        bookId = "b1",
        book = timeline,
        sleep = SleepState(SleepMode.Minutes(15), 600_000, 0, true),
    )

    val episode = PlayerState(
        connected = true,
        kind = PlayKind.Episode,
        mediaId = "e1",
        title = "The one about lighthouses",
        subtitle = "Strange Harbours",
        coverId = "p1",
        isPlaying = false,
        durationMs = 2_700_000,
        podcastId = "p1",
    )

    private fun entry(i: Int, title: String, artist: String = "J.S. Bach") =
        QueueEntry(i, "t$i", "t$i", title, artist, "al1", null, 180_000)

    val music = PlayerState(
        connected = true,
        kind = PlayKind.Track,
        mediaId = "t1",
        title = "Aria",
        subtitle = "J.S. Bach",
        album = "Goldberg Variations",
        coverId = "al1",
        trackId = "t1",
        albumId = "al1",
        artistId = "ar1",
        isPlaying = true,
        durationMs = 283_000,
        shuffle = true,
        repeat = RepeatChoice.One,
        context = QueueContext("album", "al1", "Goldberg Variations"),
        queue = listOf(entry(0, "Aria"), entry(1, "Variatio 1"), entry(2, "Variatio 2"), entry(3, "Variatio 3"), entry(4, "Variatio 4")),
        queueIndex = 0,
        upNext = listOf(entry(1, "Variatio 1"), entry(2, "Variatio 2"), entry(3, "Variatio 3"), entry(4, "Variatio 4")),
        hasNext = true,
        autoplay = AutoplayBanner("similar to Goldberg Variations"),
    )
}
