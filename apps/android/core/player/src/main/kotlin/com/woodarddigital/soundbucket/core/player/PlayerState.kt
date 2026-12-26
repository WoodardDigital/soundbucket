package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.model.Chapter

/** One row of the music queue. [index] is the position in the queue as stored (not play order). */
data class QueueEntry(
    val index: Int,
    val mediaId: String,
    val trackId: String,
    val title: String,
    val artist: String,
    val albumId: String,
    val coverHash: String?,
    val durationMs: Long,
)

/**
 * Everything the player screens draw. Position is not in here (it changes every second): read
 * [PlayerClient.positionMs] from a ticker that only runs while the UI is visible and playing.
 * For a book, [durationMs] and the position are whole-book values; use [book] for chapter-scoped ones.
 */
data class PlayerState(
    val connected: Boolean = false,
    val kind: PlayKind? = null,
    val mediaId: String? = null,
    val title: String = "",
    val subtitle: String = "",
    val album: String = "",
    val coverId: String? = null,
    val coverHash: String? = null,
    val isPlaying: Boolean = false,
    val buffering: Boolean = false,
    val durationMs: Long = 0,
    val speed: Float = 1f,
    val sleep: SleepState = SleepState(),
    val error: String? = null,
    /** Paused by a lost connection; playback resumes by itself when it returns. */
    val waitingForNetwork: Boolean = false,
    val downloaded: Boolean = false,
    // books
    val bookId: String? = null,
    val book: BookTimeline? = null,
    // episodes
    val podcastId: String? = null,
    // music
    val trackId: String? = null,
    val albumId: String? = null,
    val artistId: String? = null,
    val shuffle: Boolean = false,
    val repeat: RepeatChoice = RepeatChoice.Off,
    val context: QueueContext? = null,
    val queue: List<QueueEntry> = emptyList(),
    val queueIndex: Int = -1,
    /** The rest of the current round in play order (honours shuffle). */
    val upNext: List<QueueEntry> = emptyList(),
    val autoplay: AutoplayBanner? = null,
    val hasPrevious: Boolean = false,
    val hasNext: Boolean = false,
    /** Changes on every seek, so a paused UI re-reads the position. */
    val positionEpoch: Int = 0,
) {
    val loaded: Boolean get() = kind != null
    val chapters: List<Chapter> get() = book?.chapters.orEmpty()
}
