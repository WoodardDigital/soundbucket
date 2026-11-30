package com.woodarddigital.soundbucket.core.player

import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi

/** What the session player needs to know about the loaded item. */
interface SpokenInfo {
    /** The loaded book's timeline, or null for music and episodes. */
    val book: BookTimeline?
    val kind: PlayKind?
    val skipBackMs: Long
    val skipForwardMs: Long
}

/**
 * The player the MediaSession sees (notification, lock screen, Bluetooth, Android Auto). It wraps ExoPlayer and:
 *
 * - makes previous/next mean previous/next chapter for a book (a book is one window, so there is no previous item),
 * - makes seek back/forward use the configured intervals for books and episodes (default 15 s and 30 s),
 * - exposes no previous/next for an episode,
 * - prepares an idle player before `play()` (after the idle timeout stopped it).
 *
 * Music is left alone: ExoPlayer's previous restarts the track after 3 s, else goes back, as the web does.
 */
@UnstableApi
class SbPlayer(player: Player, private val info: SpokenInfo) : ForwardingPlayer(player) {

    private fun spoken() = info.kind == PlayKind.Book || info.kind == PlayKind.Episode
    private fun chapters(): BookTimeline? = info.book?.takeIf { it.chapters.isNotEmpty() }

    override fun getAvailableCommands(): Player.Commands {
        val base = super.getAvailableCommands()
        if (!spoken()) return base
        val b = base.buildUpon()
        b.add(Player.COMMAND_SEEK_BACK).add(Player.COMMAND_SEEK_FORWARD)
        if (chapters() != null) {
            b.add(Player.COMMAND_SEEK_TO_PREVIOUS).add(Player.COMMAND_SEEK_TO_NEXT)
            b.add(Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM).add(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
        } else {
            b.remove(Player.COMMAND_SEEK_TO_PREVIOUS).remove(Player.COMMAND_SEEK_TO_NEXT)
            b.remove(Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM).remove(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
        }
        return b.build()
    }

    override fun isCommandAvailable(command: Int): Boolean = availableCommands.contains(command)

    override fun getSeekBackIncrement(): Long = if (spoken()) info.skipBackMs else super.getSeekBackIncrement()

    override fun getSeekForwardIncrement(): Long = if (spoken()) info.skipForwardMs else super.getSeekForwardIncrement()

    override fun seekBack() {
        if (!spoken()) return super.seekBack()
        wrappedPlayer.seekTo((wrappedPlayer.currentPosition - info.skipBackMs).coerceAtLeast(0))
    }

    override fun seekForward() {
        if (!spoken()) return super.seekForward()
        val end = wrappedPlayer.duration
        val target = wrappedPlayer.currentPosition + info.skipForwardMs
        wrappedPlayer.seekTo(if (end > 0) target.coerceAtMost(end) else target)
    }

    override fun seekToPrevious() = chapterOr { it.previousChapterTarget(wrappedPlayer.currentPosition) } ?: super.seekToPrevious()

    override fun seekToPreviousMediaItem() = chapterOr { it.previousChapterTarget(wrappedPlayer.currentPosition) } ?: super.seekToPreviousMediaItem()

    override fun seekToNext() = chapterOr { it.nextChapterTarget(wrappedPlayer.currentPosition) } ?: super.seekToNext()

    override fun seekToNextMediaItem() = chapterOr { it.nextChapterTarget(wrappedPlayer.currentPosition) } ?: super.seekToNextMediaItem()

    /** Seeks to the chapter [target] and returns Unit, or returns null when this is not a chaptered book. */
    private fun chapterOr(target: (BookTimeline) -> Long?): Unit? {
        val timeline = chapters() ?: return null
        target(timeline)?.let { wrappedPlayer.seekTo(it) }
        return Unit
    }

    override fun play() {
        if (wrappedPlayer.playbackState == Player.STATE_IDLE && wrappedPlayer.mediaItemCount > 0) wrappedPlayer.prepare()
        super.play()
    }
}
