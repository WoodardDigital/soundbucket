package com.woodarddigital.soundbucket.core.player

import android.os.Handler
import android.os.Looper
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/**
 * What the home-screen widget shows, as of the last player state change. A snapshot, not a stream: the widget never
 * polls, so [progress] is where playback was when the state last changed.
 */
@Serializable
data class WidgetState(
    /** False when nothing is loaded; the widget then shows Continue listening from Room. */
    val active: Boolean = false,
    val title: String = "",
    val subtitle: String = "",
    val coverId: String? = null,
    val coverHash: String? = null,
    /** 0 to 1. For a book this is the whole book, for a song or an episode its own length. */
    val progress: Float = 0f,
    val playing: Boolean = false,
    /** `track`, `book` or `episode` ([PlayKind.wire]); decides what Skip means. */
    val kind: String? = null,
) {
    fun toJson(): String = Json.encodeToString(serializer(), this)

    companion object {
        val Idle = WidgetState()

        fun fromJson(text: String?): WidgetState =
            if (text.isNullOrEmpty()) Idle else runCatching { Json { ignoreUnknownKeys = true }.decodeFromString(serializer(), text) }.getOrDefault(Idle)

        /** The widget state for [item] with the given playback numbers. A null item (nothing loaded) is [Idle]. */
        fun of(item: MediaItem?, positionMs: Long, durationMs: Long, playing: Boolean): WidgetState {
            if (item == null) return Idle
            val md = item.mediaMetadata
            val extras = md.extras
            val duration = durationMs.takeIf { it != C.TIME_UNSET && it > 0 } ?: extras?.getLong(Extras.DURATION_MS)?.takeIf { it > 0 } ?: 0L
            val fraction = if (duration > 0) (positionMs.toDouble() / duration).coerceIn(0.0, 1.0).toFloat() else 0f
            return WidgetState(
                active = true,
                title = md.title?.toString().orEmpty(),
                subtitle = md.artist?.toString().orEmpty(),
                coverId = extras?.getString(Extras.COVER_ID),
                coverHash = extras?.getString(Extras.COVER_HASH),
                progress = fraction,
                playing = playing,
                kind = extras?.getString(Extras.KIND),
            )
        }
    }
}

/** Receives widget state from the player service. The widget module binds one; with none bound a push is a no-op. */
fun interface WidgetStateSink {
    fun push(state: WidgetState)
}

/**
 * Pushes [WidgetState] to every [WidgetStateSink] when the player's state changes (play or pause, a new item, a seek, the
 * item's metadata). There is no timer: while a song plays nothing is sent, and the widget keeps the last snapshot. Changes
 * that arrive together (an item change, then buffering, then playing) are folded into one push, and an unchanged state is
 * not sent again.
 */
class WidgetPusher(
    private val player: Player,
    private val sinks: () -> Set<WidgetStateSink>,
    private val post: (Runnable) -> Unit = Handler(Looper.getMainLooper())::post,
    private val read: () -> WidgetState = { readState(player) },
) : Player.Listener {
    private var last: WidgetState? = null
    private var pending = false

    fun attach() {
        player.addListener(this)
        schedule()
    }

    fun release() {
        player.removeListener(this)
        // The service is going away: the widget goes back to Continue listening.
        sinks().forEach { it.push(WidgetState.Idle) }
        last = WidgetState.Idle
    }

    private fun schedule() {
        if (pending) return
        pending = true
        post(Runnable {
            pending = false
            val now = snapshot()
            if (now != last) {
                last = now
                sinks().forEach { it.push(now) }
            }
        })
    }

    fun snapshot(): WidgetState = read()

    override fun onIsPlayingChanged(isPlaying: Boolean) = schedule()
    override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) = schedule()
    override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) = schedule()
    override fun onMediaMetadataChanged(mediaMetadata: androidx.media3.common.MediaMetadata) = schedule()
    override fun onPlaybackStateChanged(playbackState: Int) = schedule()
    override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo, newPosition: Player.PositionInfo, reason: Int) {
        if (reason == Player.DISCONTINUITY_REASON_SEEK || reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT) schedule()
    }
}

private fun readState(player: Player): WidgetState = WidgetState.of(
    player.currentMediaItem, player.currentPosition, player.duration, player.isPlaying || (player.playWhenReady && player.playbackState == Player.STATE_BUFFERING),
)

/** Optional sinks: Hilt multibinding with a declared empty set, so the player builds with or without a widget. */
@dagger.Module
@dagger.hilt.InstallIn(dagger.hilt.components.SingletonComponent::class)
abstract class WidgetSinksModule {
    @dagger.multibindings.Multibinds abstract fun sinks(): Set<WidgetStateSink>
}

/** Held by the service: the set of sinks Hilt gathered. */
@Singleton
class WidgetSinks @Inject constructor(val all: Set<@JvmSuppressWildcards WidgetStateSink>)
