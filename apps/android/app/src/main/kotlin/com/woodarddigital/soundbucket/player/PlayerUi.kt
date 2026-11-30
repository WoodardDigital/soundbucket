package com.woodarddigital.soundbucket.player

import androidx.compose.runtime.staticCompositionLocalOf
import com.woodarddigital.soundbucket.core.model.RadioSeed
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.player.NoopPlayerClient
import com.woodarddigital.soundbucket.core.player.PlayerClient
import com.woodarddigital.soundbucket.core.player.QueueContext

/**
 * What a screen needs to play something: the player and "open the full player". Screens read it from
 * [LocalPlayerUi], so no screen constructor changes and the screenshot tests get a player that does nothing.
 */
class PlayerUi(val client: PlayerClient, val expand: () -> Unit) {
    /** Plays a book from where it was left and opens the full player (the web's Play button). */
    fun playBook(itemId: String, startMs: Long? = null, open: Boolean = true) {
        client.playBook(itemId, autoplay = true, startMs = startMs)
        if (open) expand()
    }

    fun playEpisode(episodeId: String, open: Boolean = true) {
        client.playEpisode(episodeId, autoplay = true)
        if (open) expand()
    }

    /** Plays [tracks] as a queue. A big Play button opens the full player; tapping a row does not. */
    fun playTracks(
        tracks: List<TrackSummary>,
        context: QueueContext,
        startTrackId: String? = null,
        shuffle: Boolean? = null,
        open: Boolean = false,
    ) {
        client.playTracks(tracks, context, startTrackId, shuffle)
        if (open) expand()
    }

    fun startRadio(seed: RadioSeed) = client.startRadio(seed)
}

val LocalPlayerUi = staticCompositionLocalOf { PlayerUi(NoopPlayerClient) {} }
