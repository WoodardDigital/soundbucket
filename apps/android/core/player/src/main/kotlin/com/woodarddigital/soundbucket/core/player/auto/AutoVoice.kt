package com.woodarddigital.soundbucket.core.player.auto

import android.os.Bundle
import android.provider.MediaStore

/** What a voice request is about, from the `android.provider.MediaStore.EXTRA_MEDIA_FOCUS` extra the assistant sends. */
enum class VoiceFocus { Any, Artist, Album, Song, Playlist, Genre }

/**
 * A voice request ("play ..."): the words the user said and, when the assistant understood them, what kind of thing and its
 * parts (`EXTRA_MEDIA_ARTIST`, `_ALBUM`, `_TITLE`, `_PLAYLIST`, `_GENRE`). A request with a focus or any of those parts is
 * music-shaped, and music then outranks books.
 */
data class VoiceQuery(
    val text: String = "",
    val focus: VoiceFocus = VoiceFocus.Any,
    val artist: String? = null,
    val album: String? = null,
    val title: String? = null,
    val playlist: String? = null,
    val genre: String? = null,
) {
    val isEmpty: Boolean
        get() = text.isBlank() && artist == null && album == null && title == null && playlist == null && genre == null

    val musicShaped: Boolean
        get() = focus != VoiceFocus.Any || artist != null || album != null || title != null || playlist != null || genre != null

    /** The words to match when the structured parts do not decide it: what was said, else the most specific part. */
    val words: String
        get() = text.trim().ifEmpty { title ?: album ?: playlist ?: artist ?: genre ?: "" }.trim()

    /** The same request with the spoken words filled into the part the focus names ("play Thriller" with an album focus is album = Thriller). */
    fun resolved(): VoiceQuery {
        val said = text.trim().ifEmpty { return this }
        return when (focus) {
            VoiceFocus.Artist -> if (artist == null) copy(artist = said) else this
            VoiceFocus.Album -> if (album == null) copy(album = said) else this
            VoiceFocus.Song -> if (title == null) copy(title = said) else this
            VoiceFocus.Playlist -> if (playlist == null) copy(playlist = said) else this
            VoiceFocus.Genre -> if (genre == null) copy(genre = said) else this
            VoiceFocus.Any -> this
        }
    }

    companion object {
        fun of(text: String?, extras: Bundle?): VoiceQuery {
            fun part(key: String) = extras?.getString(key)?.trim()?.ifEmpty { null }
            val focus = when (extras?.getString(MediaStore.EXTRA_MEDIA_FOCUS)) {
                MediaStore.Audio.Artists.ENTRY_CONTENT_TYPE -> VoiceFocus.Artist
                MediaStore.Audio.Albums.ENTRY_CONTENT_TYPE -> VoiceFocus.Album
                MediaStore.Audio.Media.ENTRY_CONTENT_TYPE -> VoiceFocus.Song
                MediaStore.Audio.Playlists.ENTRY_CONTENT_TYPE -> VoiceFocus.Playlist
                MediaStore.Audio.Genres.ENTRY_CONTENT_TYPE -> VoiceFocus.Genre
                else -> VoiceFocus.Any
            }
            return VoiceQuery(
                text = text.orEmpty(),
                focus = focus,
                artist = part(MediaStore.EXTRA_MEDIA_ARTIST),
                album = part(MediaStore.EXTRA_MEDIA_ALBUM),
                title = part(MediaStore.EXTRA_MEDIA_TITLE),
                playlist = part(MediaStore.EXTRA_MEDIA_PLAYLIST),
                genre = part(MediaStore.EXTRA_MEDIA_GENRE),
            )
        }
    }
}
