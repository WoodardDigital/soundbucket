package com.woodarddigital.soundbucket.core.player

import android.content.Context
import android.os.Looper
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import com.woodarddigital.soundbucket.core.network.forPlayback
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient

/** What the share sheet's Preview button plays: [startMs] to [endMs] of the whole item. [kind] is `track`, `episode` or `book` (a sermon is a book here). */
data class PreviewRequest(val kind: String, val id: String, val startMs: Long, val endMs: Long)

/** One file position range to play: [ref] is the file (or the track or episode), the times are inside it. */
data class PreviewPlan(val ref: MediaRef, val startMs: Long, val endMs: Long) {
    val lengthMs: Long get() = (endMs - startMs).coerceAtLeast(0)

    companion object {
        /**
         * Where a preview of [startMs] to [endMs] of a book or sermon plays. The server cuts a share from the one file that holds
         * the start (it ends the clip where that file ends), so the preview does the same and plays what the link will play.
         */
        fun book(itemId: String, timeline: BookTimeline, startMs: Long, endMs: Long): PreviewPlan? {
            val files = timeline.files
            if (files.isEmpty()) return null
            val (index, inFile) = timeline.locate(startMs)
            val file = files[index]
            val fileEnd = if (file.durationMs > 0) file.durationMs else Long.MAX_VALUE
            val end = minOf(endMs - file.offsetMs, fileEnd)
            return PreviewPlan(MediaRef.BookFile(itemId, file.fileId), inFile, end)
        }

        fun single(ref: MediaRef, startMs: Long, endMs: Long) = PreviewPlan(ref, startMs, endMs)
    }
}

/** What the preview is doing. [Failed] holds a sentence for the sheet. */
sealed interface PreviewState {
    data object Idle : PreviewState
    data object Loading : PreviewState
    data object Playing : PreviewState
    data class Failed(val message: String) : PreviewState
}

/**
 * A second, small player for the share sheet. It plays the member's normal stream of the item (nothing is cut), once,
 * from the start of the selection to its end. It has nothing to do with the main player's queue, progress or play history:
 * it reports none of them. Pause the main player first. The player exists only while a preview is loading or playing and is
 * released when it ends, on [stop], or when the sheet closes.
 */
interface SnippetPreview {
    val state: StateFlow<PreviewState>
    fun play(request: PreviewRequest)
    fun stop()

    /**
     * The length in ms of the item [request] names (its times are ignored), read by preparing a player on the normal stream
     * without playing it; null when it cannot be read. Used when the server's list data has no duration.
     */
    suspend fun duration(request: PreviewRequest): Long?
}

@UnstableApi
@Singleton
class ExoSnippetPreview @Inject constructor(
    @ApplicationContext private val context: Context,
    private val okHttp: OkHttpClient,
    private val resolver: StreamResolver,
    private val local: LocalMediaLookup,
    private val spoken: SpokenSource,
) : SnippetPreview {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val _state = MutableStateFlow<PreviewState>(PreviewState.Idle)
    override val state: StateFlow<PreviewState> = _state
    private var player: ExoPlayer? = null
    private var job: Job? = null

    override fun play(request: PreviewRequest) {
        stop()
        _state.value = PreviewState.Loading
        job = scope.launch {
            try {
                val plan = plan(request)
                if (plan == null || plan.lengthMs <= 0) {
                    _state.value = PreviewState.Failed("Couldn't load a preview.")
                    return@launch
                }
                start(plan)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                release()
                _state.value = PreviewState.Failed("Couldn't load a preview.")
            }
        }
    }

    private suspend fun plan(r: PreviewRequest): PreviewPlan? = when (r.kind) {
        "track" -> PreviewPlan.single(MediaRef.Track(r.id), r.startMs, r.endMs)
        "episode" -> PreviewPlan.single(MediaRef.Episode(r.id), r.startMs, r.endMs)
        else -> spoken.book(r.id)?.let { PreviewPlan.book(r.id, BookTimeline.of(it), r.startMs, r.endMs) }
    }

    override suspend fun duration(request: PreviewRequest): Long? {
        val plan = try {
            plan(request.copy(startMs = 0, endMs = 1))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            null
        } ?: return null
        val factory = PlaybackDataSourceFactory(okHttp.forPlayback(), resolver, local, cache = null)
        val exo = ExoPlayer.Builder(context).setMediaSourceFactory(DefaultMediaSourceFactory(factory)).build()
        val found = kotlinx.coroutines.CompletableDeferred<Long?>()
        exo.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_READY) found.complete(exo.duration.takeIf { it != C.TIME_UNSET && it > 0 })
            }

            override fun onPlayerError(error: PlaybackException) {
                found.complete(null)
            }
        })
        return try {
            exo.setMediaItem(MediaItem.Builder().setUri(plan.ref.uri).build())
            exo.playWhenReady = false
            exo.prepare()
            kotlinx.coroutines.withTimeoutOrNull(20_000) { found.await() }
        } finally {
            runCatching { exo.release() }
        }
    }

    private fun start(plan: PreviewPlan) {
        val factory = PlaybackDataSourceFactory(okHttp.forPlayback(), resolver, local, cache = null)
        val exo = ExoPlayer.Builder(context)
            .setMediaSourceFactory(DefaultMediaSourceFactory(factory))
            .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_SPEECH).build(), true)
            .setHandleAudioBecomingNoisy(true)
            .build()
        player = exo
        exo.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_READY && _state.value == PreviewState.Loading) _state.value = PreviewState.Playing
                if (playbackState == Player.STATE_ENDED) finish(exo)
            }

            override fun onPlayerError(error: PlaybackException) {
                if (player === exo) {
                    release()
                    _state.value = PreviewState.Failed("Couldn't play the preview.")
                }
            }
        })
        exo.setMediaItem(MediaItem.Builder().setUri(plan.ref.uri).build())
        exo.prepare()
        exo.seekTo(plan.startMs)
        // Stop exactly at the end of the selection.
        exo.createMessage { _, _ -> finish(exo) }
            .setLooper(Looper.getMainLooper())
            .setPosition(plan.endMs)
            .setDeleteAfterDelivery(true)
            .send()
        exo.playWhenReady = true
    }

    private fun finish(exo: ExoPlayer) {
        if (player !== exo) return
        release()
        _state.value = PreviewState.Idle
    }

    override fun stop() {
        job?.cancel()
        job = null
        release()
        _state.value = PreviewState.Idle
    }

    private fun release() {
        val p = player ?: return
        player = null
        runCatching { p.stop() }
        runCatching { p.release() }
    }
}
