package com.woodarddigital.soundbucket.core.player

import android.net.Uri
import android.os.Bundle
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import com.woodarddigital.soundbucket.core.player.auto.CoverUris
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** A queue restored paused after a cold start. */
data class RestoredMusic(val items: List<MediaItem>, val index: Int, val positionMs: Long, val shuffle: Boolean, val repeat: String)

/**
 * The last music queue, kept locally so the app reopens on the song it was playing (the web's `sb.music.session`,
 * inventory 2.7). It is written on pause, on a track change and at the end of the queue, never on a timer, so a
 * paused player costs nothing. At most 300 tracks (from the current one on, plus 20 before it) and 7 days.
 */
object MusicSessionStore {
    private const val MAX_TRACKS = 300
    private const val BEFORE = 20
    private const val MAX_AGE_MS = 7 * 24 * 3_600_000L
    private val json = Json { ignoreUnknownKeys = true }

    @Serializable
    private data class Saved(
        val id: String,
        val title: String,
        val artist: String,
        val album: String,
        val albumArtist: String,
        val albumId: String,
        val artistId: String,
        val coverHash: String?,
        val durationMs: Long,
        val ctxType: String,
        val ctxId: String?,
        val ctxName: String,
        val ctxVirtual: Boolean,
    )

    @Serializable
    private data class Session(
        val v: Int = 1,
        val tracks: List<Saved>,
        val index: Int,
        val positionMs: Long,
        val shuffle: Boolean,
        val repeat: String,
        val savedAt: Long,
    )

    @UnstableApi
    fun snapshot(player: Player, now: Long): String? {
        val count = player.mediaItemCount
        val cur = player.currentMediaItemIndex
        if (count == 0 || cur < 0) return null
        val from = (cur - BEFORE).coerceAtLeast(0)
        val to = (from + MAX_TRACKS).coerceAtMost(count)
        val tracks = (from until to).mapNotNull { i ->
            val item = player.getMediaItemAt(i)
            val e = item.mediaMetadata.extras ?: return@mapNotNull null
            if (e.getString(Extras.KIND) != PlayKind.Track.wire) return@mapNotNull null
            Saved(
                id = e.getString(Extras.TRACK_ID) ?: item.mediaId,
                title = item.mediaMetadata.title?.toString().orEmpty(),
                artist = item.mediaMetadata.artist?.toString().orEmpty(),
                album = item.mediaMetadata.albumTitle?.toString().orEmpty(),
                albumArtist = item.mediaMetadata.albumArtist?.toString().orEmpty(),
                albumId = e.getString(Extras.ALBUM_ID).orEmpty(),
                artistId = e.getString(Extras.ARTIST_ID).orEmpty(),
                coverHash = e.getString(Extras.COVER_HASH),
                durationMs = e.getLong(Extras.DURATION_MS),
                ctxType = e.getString(Extras.CTX_TYPE).orEmpty(),
                ctxId = e.getString(Extras.CTX_ID),
                ctxName = e.getString(Extras.CTX_NAME).orEmpty(),
                ctxVirtual = e.getBoolean(Extras.CTX_VIRTUAL),
            )
        }
        if (tracks.isEmpty()) return null
        val repeat = when (player.repeatMode) { Player.REPEAT_MODE_ALL -> "all"; Player.REPEAT_MODE_ONE -> "one"; else -> "off" }
        return json.encodeToString(
            Session.serializer(),
            Session(1, tracks, (cur - from).coerceIn(0, tracks.lastIndex), player.currentPosition.coerceAtLeast(0), player.shuffleModeEnabled, repeat, now),
        )
    }

    fun restore(raw: String?, now: Long, covers: CoverUris? = null): RestoredMusic? {
        val s = raw?.let { runCatching { json.decodeFromString(Session.serializer(), it) }.getOrNull() } ?: return null
        if (s.v != 1 || now - s.savedAt > MAX_AGE_MS || s.tracks.isEmpty()) return null
        val items = s.tracks.map { t ->
            val extras = Bundle().apply {
                putString(Extras.KIND, PlayKind.Track.wire)
                putString(Extras.TRACK_ID, t.id)
                putString(Extras.ALBUM_ID, t.albumId)
                putString(Extras.ARTIST_ID, t.artistId)
                putString(Extras.COVER_ID, t.albumId)
                t.coverHash?.let { putString(Extras.COVER_HASH, it) }
                putString(Extras.CTX_TYPE, t.ctxType)
                t.ctxId?.let { putString(Extras.CTX_ID, it) }
                putString(Extras.CTX_NAME, t.ctxName)
                putBoolean(Extras.CTX_VIRTUAL, t.ctxVirtual)
                putLong(Extras.DURATION_MS, t.durationMs)
            }
            MediaItem.Builder()
                .setMediaId(t.id)
                .setUri(MediaRef.Track(t.id).uri)
                .setMediaMetadata(
                    MediaMetadata.Builder()
                        .setTitle(t.title).setArtist(t.artist).setAlbumTitle(t.album).setAlbumArtist(t.albumArtist)
                        .setArtworkUri(covers?.full(t.albumId, t.coverHash) ?: Uri.parse(com.woodarddigital.soundbucket.core.network.coverUrl(t.albumId, t.coverHash, com.woodarddigital.soundbucket.core.network.CoverSize.Full)))
                        .setIsPlayable(true).setIsBrowsable(false).setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC)
                        .setExtras(extras).build(),
                )
                .build()
        }
        return RestoredMusic(items, s.index.coerceIn(0, items.lastIndex), s.positionMs, s.shuffle, s.repeat)
    }
}
