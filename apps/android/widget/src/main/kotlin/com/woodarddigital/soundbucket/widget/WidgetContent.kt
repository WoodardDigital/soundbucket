package com.woodarddigital.soundbucket.widget

import android.view.KeyEvent
import com.woodarddigital.soundbucket.core.model.ContinueListeningEntry
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.player.PlayKind
import com.woodarddigital.soundbucket.core.player.WidgetState

/**
 * What the widget draws. [idle] means nothing is loaded in the player, so this is the item Continue listening would play
 * (or nothing, when there is none): tapping Play resumes it.
 */
data class WidgetContent(
    val idle: Boolean,
    val empty: Boolean,
    val title: String,
    val subtitle: String,
    val coverId: String?,
    val coverHash: String?,
    /** 0 to 1. */
    val progress: Float,
    val playing: Boolean,
    val kind: PlayKind?,
) {
    /** A song skips to the next song; a book or an episode jumps ahead by the skip interval. */
    val skipsTracks: Boolean get() = kind == PlayKind.Track

    companion object {
        const val EMPTY_TITLE = "Nothing to play yet"
        const val EMPTY_SUBTITLE = "Open SoundBucket to pick something"
        const val IDLE_LABEL = "Continue listening"

        /** [state] when the player has something loaded, otherwise [entry] (the newest of Continue listening, from Room). */
        fun of(state: WidgetState, entry: ContinueListeningEntry?): WidgetContent =
            if (state.active) {
                WidgetContent(
                    idle = false, empty = false, title = state.title.ifEmpty { "SoundBucket" }, subtitle = state.subtitle,
                    coverId = state.coverId, coverHash = state.coverHash, progress = state.progress.coerceIn(0f, 1f),
                    playing = state.playing, kind = PlayKind.of(state.kind),
                )
            } else {
                idle(entry)
            }

        fun idle(entry: ContinueListeningEntry?): WidgetContent = when (entry) {
            is ItemSummary -> WidgetContent(
                idle = true, empty = false, title = entry.title, subtitle = entry.authors.joinToString(", ") { it.name }.ifEmpty { IDLE_LABEL },
                coverId = entry.id, coverHash = entry.coverHash,
                progress = fraction(entry.progress?.positionMs, entry.progress?.durationMs ?: entry.durationMs), playing = false, kind = PlayKind.Book,
            )
            is EpisodeSummary -> WidgetContent(
                idle = true, empty = false, title = entry.title, subtitle = entry.podcastTitle.ifEmpty { IDLE_LABEL },
                coverId = entry.podcastId, coverHash = entry.coverHash,
                progress = fraction(entry.progress?.positionMs, entry.progress?.durationMs ?: entry.durationMs ?: 0), playing = false, kind = PlayKind.Episode,
            )
            else -> WidgetContent(
                idle = true, empty = true, title = EMPTY_TITLE, subtitle = EMPTY_SUBTITLE, coverId = null, coverHash = null,
                progress = 0f, playing = false, kind = null,
            )
        }

        private fun fraction(position: Long?, duration: Long): Float =
            if (position == null || duration <= 0) 0f else (position.toDouble() / duration).coerceIn(0.0, 1.0).toFloat()
    }
}

/** The media key each button sends to the player service. */
object WidgetKeys {
    fun playPause() = KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
    fun skip(c: WidgetContent) = if (c.skipsTracks) KeyEvent.KEYCODE_MEDIA_NEXT else KeyEvent.KEYCODE_MEDIA_FAST_FORWARD
    fun back(c: WidgetContent) = if (c.skipsTracks) KeyEvent.KEYCODE_MEDIA_PREVIOUS else KeyEvent.KEYCODE_MEDIA_REWIND
}
