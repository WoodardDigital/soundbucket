package com.woodarddigital.soundbucket.core.player.auto

import java.net.URLDecoder
import java.net.URLEncoder

/**
 * Media ids of the Android Auto browse tree. They are opaque to the head unit and carry everything needed to rebuild a
 * node from Room, so a node works after a process restart with no state kept anywhere.
 *
 * Folders are fixed words (`books:recent`); a thing is `<kind>:<id>`; a song carries the list it was picked from
 * (`t:<album|pl|liked|dl>:<listId>:<trackId>`) so tapping it queues that list.
 */
object AutoIds {
    const val ROOT = "root"
    /** Android Auto's "recent" request: one playable item, the newest thing to continue. */
    const val RECENT_ID = "recent"
    const val CONTINUE = "continue"
    const val DOWNLOADS = "downloads"
    const val DL_BOOKS = "dl:books"
    const val DL_ALBUMS = "dl:albums"
    const val DL_EPISODES = "dl:episodes"
    const val DL_SONGS = "dl:songs"
    const val BOOKS = "books"
    const val BOOKS_RECENT = "books:recent"
    const val BOOKS_SERIES = "books:series"
    /** Sermons live in the Books tab (the spoken-word one); the folder only exists when the user has sermons. */
    const val SERMONS = "books:sermons"
    const val SERMONS_BY_PREACHER = "sermons:preachers"
    const val MUSIC = "music"
    const val LIKED = "music:liked"
    const val PLAYLISTS = "music:playlists"
    const val ALBUMS = "music:albums"
    const val ALBUMS_ALL = "music:albums:all"
    const val ARTISTS = "music:artists"
    /** The first row of Liked songs: plays the whole list shuffled. */
    const val SHUFFLE_LIKED = "music:liked:shuffle"
    const val RADIO = "radio:current"
    const val PODCASTS = "podcasts"
    const val NEW_EPISODES = "podcasts:new"
    const val SHOWS = "podcasts:shows"

    /** The four root tabs. Auto shows at most four, so Downloads lives inside Continue listening. */
    val TABS = listOf(CONTINUE, BOOKS, MUSIC, PODCASTS)

    private val FOLDERS = setOf(
        ROOT, RECENT_ID, CONTINUE, DOWNLOADS, DL_BOOKS, DL_ALBUMS, DL_EPISODES, DL_SONGS, BOOKS, BOOKS_RECENT, BOOKS_SERIES, SERMONS,
        SERMONS_BY_PREACHER, MUSIC, LIKED, PLAYLISTS, ALBUMS, ALBUMS_ALL, ARTISTS, PODCASTS, NEW_EPISODES, SHOWS,
    )

    /** The folders whose contents change with the library or the account: the car is told to reload these (not the Recent slot, it is read per request). */
    val REFRESHABLE = listOf(
        ROOT, RECENT_ID, CONTINUE, DOWNLOADS, DL_BOOKS, DL_ALBUMS, DL_EPISODES, DL_SONGS, BOOKS, BOOKS_RECENT, BOOKS_SERIES, SERMONS,
        SERMONS_BY_PREACHER, MUSIC, LIKED, PLAYLISTS, ALBUMS, ALBUMS_ALL, ARTISTS, PODCASTS, NEW_EPISODES, SHOWS,
    )

    fun book(id: String) = "book:$id"
    fun episode(id: String) = "ep:$id"
    fun series(name: String) = "series:${enc(name)}"
    fun album(id: String) = "al:$id"
    fun playlist(id: String) = "pl:$id"
    fun show(id: String) = "show:$id"
    fun sermon(id: String) = "sermon:$id"
    fun preacher(id: String) = "preacher:${enc(id)}"
    fun artist(id: String) = "ar:$id"
    fun track(list: String, listId: String, trackId: String) = "t:$list:${enc(listId)}:$trackId"

    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8")
    private fun dec(s: String) = URLDecoder.decode(s, "UTF-8")

    sealed interface Node {
        data class Folder(val id: String) : Node
        data class Book(val id: String) : Node
        data class Episode(val id: String) : Node
        data class Series(val name: String) : Node
        data class Album(val id: String) : Node
        data class Playlist(val id: String) : Node
        data class Show(val id: String) : Node
        data class Sermon(val id: String) : Node
        data class Preacher(val id: String) : Node
        data class Artist(val id: String) : Node
        data class Track(val list: String, val listId: String, val trackId: String) : Node
        data object Radio : Node
        data object ShuffleLiked : Node
    }

    /** What [id] names, or null for anything this tree did not produce. */
    fun parse(id: String): Node? {
        if (id == RADIO) return Node.Radio
        if (id == SHUFFLE_LIKED) return Node.ShuffleLiked
        if (id in FOLDERS) return Node.Folder(id)
        val kind = id.substringBefore(':', "")
        val rest = id.substringAfter(':', "")
        if (rest.isEmpty()) return null
        return when (kind) {
            "book" -> Node.Book(rest)
            "ep" -> Node.Episode(rest)
            "series" -> runCatching { Node.Series(dec(rest)) }.getOrNull()
            "al" -> Node.Album(rest)
            "pl" -> Node.Playlist(rest)
            "show" -> Node.Show(rest)
            "sermon" -> Node.Sermon(rest)
            "preacher" -> runCatching { Node.Preacher(dec(rest)) }.getOrNull()
            "ar" -> Node.Artist(rest)
            "t" -> {
                val parts = rest.split(':', limit = 3)
                if (parts.size == 3 && parts[0] in LISTS && parts[2].isNotEmpty()) {
                    runCatching { Node.Track(parts[0], dec(parts[1]), parts[2]) }.getOrNull()
                } else null
            }
            else -> null
        }
    }

    const val LIST_ALBUM = "album"
    const val LIST_PLAYLIST = "pl"
    const val LIST_LIKED = "liked"
    const val LIST_DOWNLOADED = "dl"
    private val LISTS = setOf(LIST_ALBUM, LIST_PLAYLIST, LIST_LIKED, LIST_DOWNLOADED)
}
