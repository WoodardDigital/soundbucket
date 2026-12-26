package com.woodarddigital.soundbucket.core.player

import android.net.Uri
import android.os.Bundle
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ItemDetail
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.core.player.auto.CoverUris
import com.woodarddigital.soundbucket.core.network.coverUrl

/** `kind` of the item that is loaded. */
enum class PlayKind(val wire: String) {
    Track("track"), Book("book"), Episode("episode");

    companion object {
        fun of(wire: String?): PlayKind? = entries.firstOrNull { it.wire == wire }
    }
}

/**
 * The list a music queue was started from. [type] is `album`, `playlist`, `liked`, `radio`, `genre`, `artist`,
 * `search` or `tracks`; only the first four reach play history ([PlayContext.of]). A [virtual] list (downloaded
 * songs) has no history context either.
 */
data class QueueContext(val type: String, val id: String? = null, val name: String = "", val virtual: Boolean = false) {
    val playContext: PlayContext get() = if (virtual) PlayContext.None else PlayContext.of(type, id)
}

/** Extras on a [MediaItem]'s metadata. They survive the trip to a MediaController, so the UI can read them. */
object Extras {
    const val KIND = "sb.kind"
    const val COVER_ID = "sb.coverId"
    const val COVER_HASH = "sb.coverHash"
    const val TRACK_ID = "sb.trackId"
    const val ALBUM_ID = "sb.albumId"
    const val ARTIST_ID = "sb.artistId"
    const val BOOK_ID = "sb.bookId"
    const val EPISODE_ID = "sb.episodeId"
    const val PODCAST_ID = "sb.podcastId"
    const val CTX_TYPE = "sb.ctxType"
    const val CTX_ID = "sb.ctxId"
    const val CTX_NAME = "sb.ctxName"
    const val CTX_VIRTUAL = "sb.ctxVirtual"
    const val AUTOPLAY = "sb.autoplay"
    const val DURATION_MS = "sb.durationMs"
    const val AUTHORS = "sb.authors"
    const val MEDIA_KIND = "sb.mediaKind"

    fun kind(item: MediaItem?): PlayKind? = PlayKind.of(item?.mediaMetadata?.extras?.getString(KIND))

    fun context(item: MediaItem?): QueueContext? {
        val e = item?.mediaMetadata?.extras ?: return null
        val type = e.getString(CTX_TYPE) ?: return null
        return QueueContext(type, e.getString(CTX_ID), e.getString(CTX_NAME).orEmpty(), e.getBoolean(CTX_VIRTUAL, false))
    }
}

/**
 * Where a loaded item's artwork comes from. With [covers] it is a content URI of our own provider, the only kind a head unit
 * can load (it cannot send the bearer token); the app's own Coil loader reads the same URI through the provider. Without it
 * (tests, previews) it is the cover URL, which only the app's image loader can fetch.
 */
private fun artwork(covers: CoverUris?, id: String, hash: String?): Uri =
    covers?.full(id, hash) ?: Uri.parse(coverUrl(id, hash, CoverSize.Full))

fun trackArtists(t: TrackSummary): String = t.artists.joinToString(", ") { it.name }.ifEmpty { t.albumArtist.name }

fun trackMediaItem(t: TrackSummary, context: QueueContext, autoplay: Boolean = false, covers: CoverUris? = null): MediaItem {
    val extras = Bundle().apply {
        putString(Extras.KIND, PlayKind.Track.wire)
        putString(Extras.TRACK_ID, t.id)
        putString(Extras.ALBUM_ID, t.albumId)
        putString(Extras.ARTIST_ID, t.artists.firstOrNull()?.id ?: t.albumArtist.id)
        putString(Extras.COVER_ID, t.albumId)
        t.coverHash?.let { putString(Extras.COVER_HASH, it) }
        putString(Extras.CTX_TYPE, context.type)
        context.id?.let { putString(Extras.CTX_ID, it) }
        putString(Extras.CTX_NAME, context.name)
        putBoolean(Extras.CTX_VIRTUAL, context.virtual)
        putBoolean(Extras.AUTOPLAY, autoplay)
        putLong(Extras.DURATION_MS, t.durationMs)
    }
    return MediaItem.Builder()
        .setMediaId(t.id)
        .setUri(MediaRef.Track(t.id).uri)
        .setMediaMetadata(
            MediaMetadata.Builder()
                .setTitle(t.title)
                .setArtist(trackArtists(t))
                .setAlbumTitle(t.albumTitle)
                .setAlbumArtist(t.albumArtist.name)
                .setArtworkUri(artwork(covers, t.albumId, t.coverHash))
                .setIsPlayable(true)
                .setIsBrowsable(false)
                .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC)
                .setExtras(extras)
                .build(),
        )
        .build()
}

/** The one item a whole book (all its files) is presented as. Its uri is only a label: the media source is built from the files. */
fun bookMediaItem(d: ItemDetail, covers: CoverUris? = null): MediaItem {
    val authors = d.authors.joinToString(", ") { it.name }
    val extras = Bundle().apply {
        putString(Extras.KIND, PlayKind.Book.wire)
        putString(Extras.BOOK_ID, d.id)
        putString(Extras.COVER_ID, d.id)
        d.coverHash?.let { putString(Extras.COVER_HASH, it) }
        putString(Extras.AUTHORS, authors)
        putLong(Extras.DURATION_MS, d.durationMs)
    }
    return MediaItem.Builder()
        .setMediaId(d.id)
        .setUri(Uri.parse("${MediaRef.SCHEME}://book/${Uri.encode(d.id)}"))
        .setMediaMetadata(
            MediaMetadata.Builder()
                .setTitle(d.title)
                .setArtist(authors)
                .setAlbumTitle(d.title)
                .setArtworkUri(artwork(covers, d.id, d.coverHash))
                .setIsPlayable(true)
                .setIsBrowsable(false)
                .setMediaType(MediaMetadata.MEDIA_TYPE_AUDIO_BOOK)
                .setExtras(extras)
                .build(),
        )
        .build()
}

fun episodeMediaItem(e: EpisodeSummary, durationMs: Long, covers: CoverUris? = null): MediaItem {
    val extras = Bundle().apply {
        putString(Extras.KIND, PlayKind.Episode.wire)
        putString(Extras.EPISODE_ID, e.id)
        putString(Extras.PODCAST_ID, e.podcastId)
        putString(Extras.COVER_ID, e.podcastId)
        e.coverHash?.let { putString(Extras.COVER_HASH, it) }
        putLong(Extras.DURATION_MS, durationMs)
        putString(Extras.MEDIA_KIND, e.mediaKind)
    }
    return MediaItem.Builder()
        .setMediaId(e.id)
        .setUri(MediaRef.Episode(e.id).uri)
        .setMediaMetadata(
            MediaMetadata.Builder()
                .setTitle(e.title)
                .setArtist(e.podcastTitle)
                .setAlbumTitle(e.podcastTitle)
                .setArtworkUri(artwork(covers, e.podcastId, e.coverHash))
                .setIsPlayable(true)
                .setIsBrowsable(false)
                .setMediaType(MediaMetadata.MEDIA_TYPE_PODCAST_EPISODE)
                .setExtras(extras)
                .build(),
        )
        .build()
}
