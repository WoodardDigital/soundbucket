package com.woodarddigital.soundbucket.core.player.auto

import android.net.Uri
import android.os.Bundle
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaConstants
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ArtistSummary
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.SermonSummary
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.PodcastSummary
import com.woodarddigital.soundbucket.core.model.RadioSeed
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.player.QueueContext
import com.woodarddigital.soundbucket.core.player.trackArtists
import java.text.Collator
import java.util.Locale
import javax.inject.Inject
import javax.inject.Singleton

/** What a tapped Auto node plays. The service turns it into a queue (music) or asks the engine (books, episodes, radio). */
sealed interface AutoPlay {
    /** [tracks] is the queue (a window around the song when the list is huge) and [start] the song's index in it. */
    data class Tracks(val tracks: List<TrackSummary>, val start: Int, val context: QueueContext) : AutoPlay
    data class Book(val id: String) : AutoPlay
    data class Episode(val id: String) : AutoPlay
    data class Radio(val seed: RadioSeed) : AutoPlay

    /**
     * An empty voice request ("play SoundBucket"): pick up where the listener left off (the engine's saved session), and when
     * there is none play [then], a library mix. Null [then] means the cache has nothing either.
     */
    data class RestoreLast(val then: AutoPlay?) : AutoPlay
}

/** How a folder's children are drawn: Auto's content-style hints (1 = list, 2 = grid). */
@UnstableApi
enum class Style(val value: Int) {
    Rows(MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_LIST_ITEM),
    Tiles(MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_GRID_ITEM),
}

/** A folder's hint for its [browsable] children (more folders) and its [playable] children (things to play). */
@UnstableApi
data class StyleHint(val browsable: Style, val playable: Style)

/**
 * The Android Auto browse tree, built from Room only (see [AutoLibrarySource]) so every node works offline.
 *
 * Root (four tabs, the most Auto shows): Continue listening (with a Downloads folder first), Books (Recent, Series, and Sermons
 * when the user has any: recent sermons and a By preacher folder), Music (Liked songs with Shuffle all first, Playlists, Recent
 * albums, Albums A to Z, Artists, Radio from the current track) and Podcasts (New episodes, Shows).
 *
 * Folders larger than a page are cut with [children]'s `page` and `pageSize`. Artwork is a content URI ([CoverUris]) the
 * head unit loads through our provider, never an https URL that needs the bearer token.
 */
@UnstableApi
@Singleton
class AutoBrowseTree @Inject constructor(
    private val source: AutoLibrarySource,
    private val covers: CoverUris,
    private val icons: AutoIcons,
) {
    // --- the tree ------------------------------------------------------------------------------------------------

    /** The root for Auto's "recent" request: one folder whose only child is the newest thing to continue. */
    fun recentRoot(): MediaItem = folderItem(AutoIds.RECENT_ID)

    fun root(): MediaItem = folder(AutoIds.ROOT, "SoundBucket", null, null, null)

    /** Hints that go with the root result: Auto reads them to decide it may use grids and lists at all. */
    fun rootExtras(): Bundle = Bundle().apply {
        putBoolean(CONTENT_STYLE_SUPPORTED, true)
        putInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_BROWSABLE, Style.Rows.value)
        putInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_PLAYABLE, Style.Rows.value)
    }

    /** The hint to send with [parentId]'s children, or null for the root. */
    fun hintFor(parentId: String): StyleHint? = when (AutoIds.parse(parentId)) {
        is AutoIds.Node.Folder -> HINTS[parentId] ?: LIST
        is AutoIds.Node.Series -> GRID_BOOKS
        is AutoIds.Node.Album, is AutoIds.Node.Playlist, is AutoIds.Node.Show, is AutoIds.Node.Preacher -> LIST
        is AutoIds.Node.Artist -> GRID_BOOKS
        else -> null
    }

    fun extrasFor(parentId: String): Bundle? = hintFor(parentId)?.let(::hintExtras)

    /** One node (for `onGetItem` and for the player to rebuild metadata). Null when it is gone or not ours. */
    suspend fun item(id: String): MediaItem? = when (val n = AutoIds.parse(id)) {
        null -> null
        AutoIds.Node.Radio -> radioItem()
        AutoIds.Node.ShuffleLiked -> shuffleLikedItem()
        is AutoIds.Node.Folder -> if (id == AutoIds.ROOT) root() else folderItem(id)
        is AutoIds.Node.Book -> (source.allBooks() + source.recentBooks()).firstOrNull { it.id == n.id }?.let(::bookItem)
        is AutoIds.Node.Episode -> (source.episode(n.id) ?: (source.newEpisodes() + source.downloadedEpisodes()).firstOrNull { it.id == n.id })?.let(::episodeItem)
        is AutoIds.Node.Sermon -> source.sermon(n.id)?.let(::sermonItem)
        is AutoIds.Node.Preacher -> source.sermons().firstOrNull { it.preacher?.id == n.id }?.let { preacherItem(it.preacher!!, 1) }
        is AutoIds.Node.Artist -> source.artist(n.id)?.first?.let(::artistItem)
        is AutoIds.Node.Album -> source.album(n.id)?.first?.let(::albumItem)
        is AutoIds.Node.Playlist -> source.playlist(n.id)?.first?.let(::playlistItem)
        is AutoIds.Node.Show -> source.show(n.id)?.let(::showItem)
        is AutoIds.Node.Series -> source.allBooks().firstOrNull { it.series.firstOrNull()?.name == n.name }?.let { seriesItem(n.name, it) }
        is AutoIds.Node.Track -> tracksOf(n.list, n.listId)?.firstOrNull { it.id == n.trackId }?.let { trackItem(it, n.list, n.listId) }
    }

    /** Children of [parentId], one [page] of [pageSize] (0-based). Null means [parentId] is not a node of this tree. */
    suspend fun children(parentId: String, page: Int, pageSize: Int): List<MediaItem>? {
        val all = allChildren(parentId) ?: return null
        if (pageSize <= 0 || pageSize == Int.MAX_VALUE) return all
        val from = page.toLong() * pageSize
        if (from >= all.size) return emptyList()
        return all.subList(from.toInt(), minOf(all.size.toLong(), from + pageSize).toInt())
    }

    private suspend fun allChildren(parentId: String): List<MediaItem>? = when (val n = AutoIds.parse(parentId)) {
        null, AutoIds.Node.Radio, AutoIds.Node.ShuffleLiked -> null
        is AutoIds.Node.Folder -> folderChildren(n.id)
        is AutoIds.Node.Series -> source.allBooks().filter { it.series.firstOrNull()?.name == n.name }.sortedWith(bySequence(n.name)).map(::bookItem)
        is AutoIds.Node.Album -> source.album(n.id)?.second?.map { trackItem(it, AutoIds.LIST_ALBUM, n.id) }
        is AutoIds.Node.Playlist -> source.playlist(n.id)?.second?.map { trackItem(it, AutoIds.LIST_PLAYLIST, n.id) }
        is AutoIds.Node.Show -> source.episodes(n.id).map(::episodeItem)
        is AutoIds.Node.Preacher -> source.sermons().filter { it.preacher?.id == n.id }.map(::sermonItem)
        is AutoIds.Node.Artist -> source.artist(n.id)?.second?.map(::albumItem)
        is AutoIds.Node.Book, is AutoIds.Node.Episode, is AutoIds.Node.Track, is AutoIds.Node.Sermon -> null
    }

    private suspend fun folderChildren(id: String): List<MediaItem>? = when (id) {
        AutoIds.ROOT -> AutoIds.TABS.map { folderItem(it) }
        AutoIds.RECENT_ID -> source.continueListening().take(1).mapNotNull(::entryItem)
        AutoIds.CONTINUE -> listOf(folderItem(AutoIds.DOWNLOADS)) + source.continueListening().mapNotNull(::entryItem)
        AutoIds.DOWNLOADS -> listOf(AutoIds.DL_BOOKS, AutoIds.DL_ALBUMS, AutoIds.DL_SONGS, AutoIds.DL_EPISODES).map { folderItem(it) }
        AutoIds.DL_BOOKS -> source.downloadedBooks().map(::bookItem)
        AutoIds.DL_ALBUMS -> source.downloadedAlbums().map(::albumItem)
        AutoIds.DL_SONGS -> source.downloadedTracks().map { trackItem(it, AutoIds.LIST_DOWNLOADED, "-") }
        AutoIds.DL_EPISODES -> source.downloadedEpisodes().map(::episodeItem)
        AutoIds.BOOKS -> listOf(folderItem(AutoIds.BOOKS_RECENT), folderItem(AutoIds.BOOKS_SERIES)) +
            if (source.sermons().isNotEmpty()) listOf(folderItem(AutoIds.SERMONS)) else emptyList()
        AutoIds.SERMONS -> {
            val sermons = source.sermons()
            (if (sermons.any { it.preacher != null }) listOf(folderItem(AutoIds.SERMONS_BY_PREACHER)) else emptyList()) +
                sermons.take(RECENT_LIMIT).map(::sermonItem)
        }
        AutoIds.SERMONS_BY_PREACHER -> preacherFolders()
        AutoIds.BOOKS_RECENT -> source.recentBooks().take(RECENT_LIMIT).map(::bookItem)
        AutoIds.BOOKS_SERIES -> seriesFolders()
        AutoIds.MUSIC -> listOf(
            folderItem(AutoIds.LIKED), folderItem(AutoIds.PLAYLISTS), folderItem(AutoIds.ALBUMS), folderItem(AutoIds.ALBUMS_ALL),
            folderItem(AutoIds.ARTISTS), radioItem(),
        )
        AutoIds.LIKED -> source.likedTracks().let { liked ->
            if (liked.isEmpty()) emptyList() else listOf(shuffleLikedItem()) + liked.map { trackItem(it, AutoIds.LIST_LIKED, "-") }
        }
        AutoIds.PLAYLISTS -> source.playlists().filter { it.kind != "downloaded" }.map(::playlistItem)
        AutoIds.ALBUMS -> source.recentAlbums().take(RECENT_LIMIT).map(::albumItem)
        AutoIds.ALBUMS_ALL -> collated(source.allAlbums()) { it.title }.map(::albumItem)
        AutoIds.ARTISTS -> collated(source.artists()) { it.name }.map(::artistItem)
        AutoIds.PODCASTS -> listOf(folderItem(AutoIds.NEW_EPISODES), folderItem(AutoIds.SHOWS))
        AutoIds.NEW_EPISODES -> source.newEpisodes().take(RECENT_LIMIT).map(::episodeItem)
        AutoIds.SHOWS -> source.shows().map(::showItem)
        else -> null
    }

    private fun <T> collated(list: List<T>, name: (T) -> String): List<T> {
        val collator = Collator.getInstance(Locale.ROOT)
        return list.sortedWith { a, b -> collator.compare(name(a), name(b)) }
    }

    /** One folder per preacher in the cached sermons, A to Z. Sermons with no preacher are only in the recent list. */
    private suspend fun preacherFolders(): List<MediaItem> {
        val byPreacher = source.sermons().filter { it.preacher != null }.groupBy { it.preacher!!.id }
        return collated(byPreacher.values.toList()) { it.first().preacher!!.name }.map { preacherItem(it.first().preacher!!, it.size) }
    }

    private suspend fun seriesFolders(): List<MediaItem> {
        val collator = Collator.getInstance(Locale.ROOT)
        return source.allBooks().filter { it.series.isNotEmpty() }.groupBy { it.series.first().name }
            .entries.sortedWith { a, b -> collator.compare(a.key, b.key) }
            .map { (name, books) -> seriesItem(name, books.first()) }
    }

    /** Refreshes the cached lists the tree reads, each within its own cache lifetime. True when any was refetched. */
    suspend fun refresh(): Boolean = source.refreshStale()

    // --- search -------------------------------------------------------------------------------------------------

    /** Books, series, albums, songs, artists, shows, sermons and playlists whose name matches [term], from what is cached. */
    suspend fun search(term: String): List<MediaItem> {
        val q = term.trim()
        if (q.isEmpty()) return emptyList()
        return source.searchBooks(q).take(SEARCH_LIMIT).map(::bookItem) +
            seriesMatching(q).take(SEARCH_LIMIT).map { (name, first) -> seriesItem(name, first) } +
            source.searchAlbums(q).take(SEARCH_LIMIT).map(::albumItem) +
            source.searchTracks(q).take(SEARCH_LIMIT).map { trackItem(it, AutoIds.LIST_ALBUM, it.albumId) } +
            artistsMatching(q).take(SEARCH_LIMIT).map(::artistItem) +
            source.searchShows(q).take(SEARCH_LIMIT).map(::showItem) +
            sermonsMatching(q).take(SEARCH_LIMIT).map(::sermonItem) +
            playlistsMatching(q).take(SEARCH_LIMIT).map(::playlistItem)
    }

    private suspend fun seriesMatching(q: String): List<Pair<String, ItemSummary>> =
        source.allBooks().filter { it.series.isNotEmpty() }.groupBy { it.series.first().name }
            .filterKeys { it.contains(q, ignoreCase = true) }.map { (name, books) -> name to books.first() }

    private suspend fun artistsMatching(q: String) = source.artists().filter { it.name.contains(q, ignoreCase = true) }

    private suspend fun sermonsMatching(q: String) =
        source.sermons().filter { it.title.contains(q, ignoreCase = true) || it.preacher?.name?.contains(q, ignoreCase = true) == true }

    private suspend fun playlistsMatching(q: String) =
        source.playlists().filter { it.kind != "downloaded" && it.name.contains(q, ignoreCase = true) }

    // --- playing ------------------------------------------------------------------------------------------------

    /**
     * What to play for a tapped [mediaId]. [currentTrackId] is the song now playing, which "Radio from the current track"
     * starts from. Null means there is nothing to play (an unknown id, a gone track, no current song).
     */
    suspend fun resolve(mediaId: String, currentTrackId: String?): AutoPlay? = when (val n = AutoIds.parse(mediaId)) {
        is AutoIds.Node.Book -> AutoPlay.Book(n.id)
        // A sermon plays through the book machinery with its own id.
        is AutoIds.Node.Sermon -> AutoPlay.Book(n.id)
        is AutoIds.Node.Episode -> AutoPlay.Episode(n.id)
        AutoIds.Node.Radio -> currentTrackId?.let { AutoPlay.Radio(RadioSeed("track", it)) } ?: AutoPlay.Radio(RadioSeed("liked"))
        AutoIds.Node.ShuffleLiked -> likedShuffled()
        is AutoIds.Node.Track -> queueFor(n)
        is AutoIds.Node.Album -> source.album(n.id)?.let { (a, t) -> if (t.isEmpty()) null else AutoPlay.Tracks(t, 0, QueueContext("album", a.id, a.title)) }
        is AutoIds.Node.Playlist -> source.playlist(n.id)?.let { (p, t) -> if (t.isEmpty()) null else AutoPlay.Tracks(t, 0, QueueContext("playlist", p.id, p.name)) }
        is AutoIds.Node.Show -> showPlay(n.id)
        is AutoIds.Node.Series -> seriesPlay(n.name)
        is AutoIds.Node.Artist -> source.artist(n.id)?.first?.let { artistPlay(it) }
        else -> null
    }

    /** A plain voice request: the words only. */
    suspend fun resolveSearch(term: String, currentTrackId: String?): AutoPlay? = resolveSearch(VoiceQuery(text = term), currentTrackId)

    /**
     * What a voice request plays. Empty: Continue listening, else the saved session, else Liked songs shuffled, else the newest
     * album ([AutoPlay.RestoreLast]). Otherwise the structured parts the assistant sent (song, album, playlist, artist, genre) decide
     * first; then every cached match is ranked by how well its name fits (exact, prefix, contains), music before everything else
     * when the request is music-shaped. A show plays its newest unplayed episode and a series its first unfinished book.
     */
    suspend fun resolveSearch(voice: VoiceQuery, currentTrackId: String?): AutoPlay? {
        if (voice.isEmpty) return resolveEmpty()
        val v = voice.resolved()
        structured(v)?.let { return it }
        val q = v.words
        if (q.isEmpty()) return null
        val ranked = candidates(q).sortedWith(
            compareByDescending<Candidate> { v.musicShaped && it.kind.music }.thenByDescending { it.score }.thenBy { it.kind.ordinal },
        )
        for (c in ranked) c.play()?.let { return it }
        return null
    }

    private suspend fun resolveEmpty(): AutoPlay? {
        val first = when (val e = source.continueListening().firstOrNull()) {
            is ItemSummary -> AutoPlay.Book(e.id)
            // A sermon plays through the book machinery with its own id.
            is SermonSummary -> AutoPlay.Book(e.id)
            is EpisodeSummary -> AutoPlay.Episode(e.id)
            else -> null
        }
        return first ?: AutoPlay.RestoreLast(likedShuffled() ?: newestAlbum())
    }

    private suspend fun likedShuffled(): AutoPlay? {
        val liked = source.likedTracks()
        if (liked.isEmpty()) return null
        return AutoPlay.Tracks(liked.shuffled().take(QUEUE_MAX), 0, QueueContext("liked", null, "Liked songs"))
    }

    private suspend fun newestAlbum(): AutoPlay? {
        for (a in source.recentAlbums().take(5)) {
            val tracks = source.album(a.id)?.second.orEmpty()
            if (tracks.isNotEmpty()) return AutoPlay.Tracks(tracks, 0, QueueContext("album", a.id, a.title))
        }
        return null
    }

    /** The parts of a music-shaped request, most specific first: song, album, playlist, artist, genre. Null when none of them finds anything. */
    private suspend fun structured(v: VoiceQuery): AutoPlay? {
        v.title?.let { title ->
            // Best name first (exact, prefix, contains), the requested artist breaking a tie.
            val pick = source.searchTracks(title).map { it to score(it.title, title) }.filter { it.second > 0 }
                .sortedWith(compareByDescending<Pair<TrackSummary, Int>> { it.second }.thenByDescending { v.artist != null && hasArtist(it.first, v.artist) })
                .firstOrNull()?.first
            pick?.let { t -> queueFor(AutoIds.Node.Track(AutoIds.LIST_ALBUM, t.albumId, t.id))?.let { return it } }
        }
        v.album?.let { name ->
            val pick = source.searchAlbums(name).map { it to score(it.title, name) }.filter { it.second > 0 }
                .sortedWith(compareByDescending<Pair<AlbumSummary, Int>> { it.second }.thenByDescending { v.artist != null && it.first.albumArtist.name.contains(v.artist, ignoreCase = true) })
                .firstOrNull()?.first
            pick?.let { a -> resolve(AutoIds.album(a.id), null)?.let { return it } }
        }
        v.playlist?.let { name ->
            playlistsMatching(name).maxByOrNull { score(it.name, name) }?.let { p -> resolve(AutoIds.playlist(p.id), null)?.let { return it } }
        }
        v.artist?.let { name ->
            val artist = artistsMatching(name).maxByOrNull { score(it.name, name) }
            artistTracks(artist?.id, artist?.name ?: name)?.let { return it }
        }
        v.genre?.let { name ->
            val tracks = source.genreTracks(name)
            if (tracks.isNotEmpty()) return AutoPlay.Tracks(tracks.shuffled().take(QUEUE_MAX), 0, QueueContext("genre", null, name))
        }
        return null
    }

    private fun hasArtist(t: TrackSummary, name: String) =
        (t.artists + t.albumArtist).any { it.name.contains(name, ignoreCase = true) }

    /** The artist's cached songs as a shuffled queue (the way an artist is played from a voice request). Null when none are cached. */
    private suspend fun artistTracks(id: String?, name: String): AutoPlay? {
        val tracks = source.searchTracks(name).filter { t -> (t.artists + t.albumArtist).any { (id != null && it.id == id) || it.name.equals(name, ignoreCase = true) } }
        if (tracks.isEmpty()) return null
        return AutoPlay.Tracks(tracks.shuffled().take(QUEUE_MAX), 0, QueueContext("artist", id, name))
    }

    private suspend fun artistPlay(a: ArtistSummary) = artistTracks(a.id, a.name)

    /** The show's newest episode that is not finished, else its newest. */
    private suspend fun showPlay(showId: String): AutoPlay? {
        val episodes = source.episodes(showId).ifEmpty { source.newEpisodes().filter { it.podcastId == showId } }
        val pick = episodes.firstOrNull { it.progress?.isFinished != true } ?: episodes.firstOrNull() ?: return null
        return AutoPlay.Episode(pick.id)
    }

    /** The series' first unfinished book in reading order, else its first. */
    private suspend fun seriesPlay(name: String): AutoPlay? {
        val books = source.allBooks().filter { it.series.firstOrNull()?.name == name }.sortedWith(bySequence(name))
        val pick = books.firstOrNull { it.progress?.isFinished != true } ?: books.firstOrNull() ?: return null
        return AutoPlay.Book(pick.id)
    }

    /** Where a match sits among the kinds, in the order they win ties; [music] kinds go first for a music-shaped request. */
    private enum class Kind(val music: Boolean) { Book(false), Series(false), Album(true), Track(true), Artist(true), Playlist(true), Show(false), Sermon(false) }

    private class Candidate(val kind: Kind, val score: Int, val play: suspend () -> AutoPlay?)

    private fun score(title: String, q: String): Int = when {
        title.trim().equals(q, ignoreCase = true) -> 3
        title.trim().startsWith(q, ignoreCase = true) -> 2
        title.contains(q, ignoreCase = true) -> 1
        else -> 0
    }

    /** The [SEARCH_LIMIT] best-named of [list]: scored first, then cut, so an exact match is never lost behind loose ones. */
    private fun <T> best(list: List<T>, q: String, name: (T) -> String): List<Pair<T, Int>> =
        list.map { it to score(name(it), q) }.sortedByDescending { it.second }.take(SEARCH_LIMIT)

    private suspend fun candidates(q: String): List<Candidate> {
        val out = ArrayList<Candidate>()
        best(source.searchBooks(q), q) { it.title }.forEach { (b, sc) -> out += Candidate(Kind.Book, sc) { AutoPlay.Book(b.id) } }
        best(seriesMatching(q), q) { it.first }.forEach { (m, sc) -> out += Candidate(Kind.Series, sc) { seriesPlay(m.first) } }
        best(source.searchAlbums(q), q) { it.title }.forEach { (a, sc) -> out += Candidate(Kind.Album, sc) { resolve(AutoIds.album(a.id), null) } }
        best(source.searchTracks(q), q) { it.title }.forEach { (t, sc) ->
            out += Candidate(Kind.Track, sc) { queueFor(AutoIds.Node.Track(AutoIds.LIST_ALBUM, t.albumId, t.id)) }
        }
        best(artistsMatching(q), q) { it.name }.forEach { (a, sc) -> out += Candidate(Kind.Artist, sc) { artistPlay(a) } }
        best(playlistsMatching(q), q) { it.name }.forEach { (p, sc) -> out += Candidate(Kind.Playlist, sc) { resolve(AutoIds.playlist(p.id), null) } }
        best(source.searchShows(q), q) { it.title }.forEach { (sh, sc) -> out += Candidate(Kind.Show, sc) { showPlay(sh.id) } }
        best(sermonsMatching(q), q) { it.title }.forEach { (se, sc) -> out += Candidate(Kind.Sermon, sc) { AutoPlay.Book(se.id) } }
        return out
    }

    /**
     * A fingerprint of what the car would list in the main folders (names and order). Two equal values mean a refresh changed nothing
     * the car shows, so it need not reload.
     */
    suspend fun signature(): Int = listOf(
        AutoIds.CONTINUE, AutoIds.BOOKS_RECENT, AutoIds.SERMONS, AutoIds.LIKED, AutoIds.PLAYLISTS, AutoIds.ALBUMS, AutoIds.NEW_EPISODES, AutoIds.SHOWS,
    ).map { id -> children(id, 0, 0)?.map { it.mediaId to it.mediaMetadata.title?.toString() } }.hashCode()

    private suspend fun queueFor(t: AutoIds.Node.Track): AutoPlay? {
        val (ctx, list) = when (t.list) {
            AutoIds.LIST_ALBUM -> source.album(t.listId)?.let { (a, tracks) -> QueueContext("album", a.id, a.title) to tracks }
            AutoIds.LIST_PLAYLIST -> source.playlist(t.listId)?.let { (p, tracks) -> QueueContext("playlist", p.id, p.name) to tracks }
            AutoIds.LIST_LIKED -> QueueContext("liked", null, "Liked songs") to source.likedTracks()
            AutoIds.LIST_DOWNLOADED -> QueueContext("downloaded", null, "Downloaded", virtual = true) to source.downloadedTracks()
            else -> null
        } ?: return null
        val index = list.indexOfFirst { it.id == t.trackId }
        if (index < 0) return null
        // A queue of thousands is a window around the song (ExoPlayer holds every item and the head unit lists them).
        val from = (index - QUEUE_BEFORE).coerceAtLeast(0)
        val to = minOf(list.size, from + QUEUE_MAX)
        return AutoPlay.Tracks(list.subList(from, to), index - from, ctx)
    }

    private suspend fun tracksOf(list: String, listId: String): List<TrackSummary>? = when (list) {
        AutoIds.LIST_ALBUM -> source.album(listId)?.second
        AutoIds.LIST_PLAYLIST -> source.playlist(listId)?.second
        AutoIds.LIST_LIKED -> source.likedTracks()
        AutoIds.LIST_DOWNLOADED -> source.downloadedTracks()
        else -> null
    }

    // --- items --------------------------------------------------------------------------------------------------

    private fun entryItem(e: com.woodarddigital.soundbucket.core.model.ContinueListeningEntry): MediaItem? = when (e) {
        is ItemSummary -> bookItem(e)
        is SermonSummary -> sermonItem(e)
        is EpisodeSummary -> episodeItem(e)
        else -> null
    }

    private fun folderItem(id: String): MediaItem = when (id) {
        AutoIds.RECENT_ID -> folder(id, "Recent", null, icons.continueListening, MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)
        AutoIds.CONTINUE -> folder(id, "Continue listening", null, icons.continueListening, MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)
        AutoIds.DOWNLOADS -> folder(id, "Downloads", "On this phone", icons.downloads, MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)
        AutoIds.DL_BOOKS -> folder(id, "Books", null, icons.books, MediaMetadata.MEDIA_TYPE_FOLDER_AUDIO_BOOKS)
        AutoIds.DL_ALBUMS -> folder(id, "Albums", null, icons.music, MediaMetadata.MEDIA_TYPE_FOLDER_ALBUMS)
        AutoIds.DL_SONGS -> folder(id, "Songs", null, icons.music, MediaMetadata.MEDIA_TYPE_PLAYLIST)
        AutoIds.DL_EPISODES -> folder(id, "Episodes", null, icons.podcasts, MediaMetadata.MEDIA_TYPE_FOLDER_PODCASTS)
        AutoIds.BOOKS -> folder(id, "Books", null, icons.books, MediaMetadata.MEDIA_TYPE_FOLDER_AUDIO_BOOKS)
        AutoIds.BOOKS_RECENT -> folder(id, "Recent", null, icons.books, MediaMetadata.MEDIA_TYPE_FOLDER_AUDIO_BOOKS)
        AutoIds.BOOKS_SERIES -> folder(id, "Series", null, icons.books, MediaMetadata.MEDIA_TYPE_FOLDER_AUDIO_BOOKS)
        AutoIds.SERMONS -> folder(id, "Sermons", null, icons.books, MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)
        AutoIds.SERMONS_BY_PREACHER -> folder(id, "By preacher", null, icons.books, MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)
        AutoIds.MUSIC -> folder(id, "Music", null, icons.music, MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)
        AutoIds.LIKED -> folder(id, "Liked songs", null, icons.liked, MediaMetadata.MEDIA_TYPE_PLAYLIST)
        AutoIds.PLAYLISTS -> folder(id, "Playlists", null, icons.music, MediaMetadata.MEDIA_TYPE_FOLDER_PLAYLISTS)
        AutoIds.ALBUMS -> folder(id, "Recent albums", null, icons.music, MediaMetadata.MEDIA_TYPE_FOLDER_ALBUMS)
        AutoIds.ALBUMS_ALL -> folder(id, "Albums", "A to Z", icons.music, MediaMetadata.MEDIA_TYPE_FOLDER_ALBUMS)
        AutoIds.ARTISTS -> folder(id, "Artists", null, icons.music, MediaMetadata.MEDIA_TYPE_FOLDER_ARTISTS)
        AutoIds.PODCASTS -> folder(id, "Podcasts", null, icons.podcasts, MediaMetadata.MEDIA_TYPE_FOLDER_PODCASTS)
        AutoIds.NEW_EPISODES -> folder(id, "New episodes", null, icons.podcasts, MediaMetadata.MEDIA_TYPE_FOLDER_PODCASTS)
        AutoIds.SHOWS -> folder(id, "Shows", null, icons.podcasts, MediaMetadata.MEDIA_TYPE_FOLDER_PODCASTS)
        else -> folder(id, id, null, null, MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)
    }

    private fun shuffleLikedItem(): MediaItem = playable(
        AutoIds.SHUFFLE_LIKED, "Shuffle all liked", null, icons.liked, null, MediaMetadata.MEDIA_TYPE_PLAYLIST, null,
    )

    private fun artistItem(a: ArtistSummary): MediaItem {
        val art = a.coverAlbumId?.let { covers.thumb(it, a.coverHash) } ?: icons.music
        return folder(AutoIds.artist(a.id), a.name, if (a.albumCount > 0) "${a.albumCount} albums" else null, null, MediaMetadata.MEDIA_TYPE_ARTIST, art = art)
    }

    private fun preacherItem(p: com.woodarddigital.soundbucket.core.model.PersonRef, count: Int): MediaItem =
        folder(AutoIds.preacher(p.id), p.name, "$count sermons", icons.books, MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)

    private fun radioItem(): MediaItem = playable(
        AutoIds.RADIO, "Radio from the current track", "Similar songs", icons.radio, null, MediaMetadata.MEDIA_TYPE_PLAYLIST, null,
    )

    private fun folder(id: String, title: String, subtitle: String?, icon: Uri?, type: Int?, art: Uri? = null): MediaItem {
        val b = MediaMetadata.Builder().setTitle(title).setIsBrowsable(true).setIsPlayable(false)
        subtitle?.let { b.setSubtitle(it) }
        (art ?: icon)?.let { b.setArtworkUri(it) }
        type?.let { b.setMediaType(it) }
        hintFor(id)?.let { b.setExtras(hintExtras(it)) }
        return MediaItem.Builder().setMediaId(id).setMediaMetadata(b.build()).build()
    }

    private fun playable(id: String, title: String, subtitle: String?, art: Uri?, artist: String?, type: Int, extras: Bundle?): MediaItem {
        val b = MediaMetadata.Builder().setTitle(title).setIsBrowsable(false).setIsPlayable(true).setMediaType(type)
        subtitle?.let { b.setSubtitle(it) }
        artist?.let { b.setArtist(it) }
        art?.let { b.setArtworkUri(it) }
        extras?.let { b.setExtras(it) }
        return MediaItem.Builder().setMediaId(id).setMediaMetadata(b.build()).build()
    }

    private fun bookItem(b: ItemSummary): MediaItem {
        val authors = b.authors.joinToString(", ") { it.name }
        return playable(
            AutoIds.book(b.id), b.title, authors.ifEmpty { null }, covers.thumb(b.id, b.coverHash), authors.ifEmpty { null },
            MediaMetadata.MEDIA_TYPE_AUDIO_BOOK, completion(b.progress?.positionMs, b.progress?.durationMs ?: b.durationMs, b.progress?.isFinished),
        )
    }

    /** A sermon: a playable item (its id plays through the book machinery), the preacher as the artist. */
    private fun sermonItem(s: SermonSummary): MediaItem {
        val preacher = s.preacher?.name
        return playable(
            AutoIds.sermon(s.id), s.title, preacher, covers.thumb(s.id, s.coverKey), preacher,
            MediaMetadata.MEDIA_TYPE_AUDIO_BOOK, completion(s.progress?.positionMs, s.progress?.durationMs ?: s.durationMs ?: 0, s.progress?.played),
        )
    }

    private fun episodeItem(e: EpisodeSummary): MediaItem = playable(
        AutoIds.episode(e.id), e.title, e.podcastTitle.ifEmpty { null }, covers.thumb(e.podcastId, e.coverHash), e.podcastTitle.ifEmpty { null },
        MediaMetadata.MEDIA_TYPE_PODCAST_EPISODE, completion(e.progress?.positionMs, e.progress?.durationMs ?: e.durationMs ?: 0, e.progress?.isFinished),
    )

    private fun trackItem(t: TrackSummary, list: String, listId: String): MediaItem = playable(
        AutoIds.track(list, listId, t.id), t.title, trackArtists(t).ifEmpty { null }, covers.thumb(t.albumId, t.coverHash), trackArtists(t).ifEmpty { null },
        MediaMetadata.MEDIA_TYPE_MUSIC, null,
    )

    private fun albumItem(a: AlbumSummary): MediaItem =
        folder(AutoIds.album(a.id), a.title, a.albumArtist.name, null, MediaMetadata.MEDIA_TYPE_ALBUM, art = covers.thumb(a.id, a.coverHash))

    private fun playlistItem(p: PlaylistSummary): MediaItem {
        val cover = p.coverAlbumId?.let { covers.thumb(it, p.coverHash) } ?: icons.music
        return folder(AutoIds.playlist(p.id), p.name, if (p.trackCount > 0) "${p.trackCount} songs" else null, null, MediaMetadata.MEDIA_TYPE_PLAYLIST, art = cover)
    }

    private fun showItem(p: PodcastSummary): MediaItem =
        folder(AutoIds.show(p.id), p.title, p.author, null, MediaMetadata.MEDIA_TYPE_PODCAST, art = covers.thumb(p.id, p.coverHash))

    private fun seriesItem(name: String, first: ItemSummary): MediaItem =
        folder(AutoIds.series(name), name, null, null, MediaMetadata.MEDIA_TYPE_FOLDER_AUDIO_BOOKS, art = covers.thumb(first.id, first.coverHash))

    /** Auto draws a progress bar from these two extras. */
    private fun completion(positionMs: Long?, durationMs: Long, finished: Boolean?): Bundle? {
        if (positionMs == null && finished != true) return null
        return Bundle().apply {
            when {
                finished == true -> putInt(MediaConstants.EXTRAS_KEY_COMPLETION_STATUS, MediaConstants.EXTRAS_VALUE_COMPLETION_STATUS_FULLY_PLAYED)
                (positionMs ?: 0) <= 0 -> putInt(MediaConstants.EXTRAS_KEY_COMPLETION_STATUS, MediaConstants.EXTRAS_VALUE_COMPLETION_STATUS_NOT_PLAYED)
                else -> {
                    putInt(MediaConstants.EXTRAS_KEY_COMPLETION_STATUS, MediaConstants.EXTRAS_VALUE_COMPLETION_STATUS_PARTIALLY_PLAYED)
                    if (durationMs > 0) putDouble(MediaConstants.EXTRAS_KEY_COMPLETION_PERCENTAGE, (positionMs!!.toDouble() / durationMs).coerceIn(0.0, 1.0))
                }
            }
        }
    }

    private fun bySequence(series: String) = compareBy<ItemSummary> { b ->
        b.series.firstOrNull { it.name == series }?.sequence?.let { LEADING_NUMBER.find(it)?.value?.trim()?.toDoubleOrNull() } ?: Double.POSITIVE_INFINITY
    }

    private fun hintExtras(h: StyleHint) = Bundle().apply {
        putInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_BROWSABLE, h.browsable.value)
        putInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_PLAYABLE, h.playable.value)
    }

    companion object {
        const val CONTENT_STYLE_SUPPORTED = "android.media.browse.CONTENT_STYLE_SUPPORTED"
        const val RECENT_LIMIT = 50
        const val SEARCH_LIMIT = 10
        const val QUEUE_BEFORE = 50
        const val QUEUE_MAX = 500
        private val LEADING_NUMBER = Regex("""^\s*[+-]?(\d+\.?\d*|\.\d+)""")
        private val LIST = StyleHint(Style.Rows, Style.Rows)
        private val GRID_BOOKS = StyleHint(Style.Tiles, Style.Tiles)
        private val HINTS = mapOf(
            AutoIds.CONTINUE to LIST,
            AutoIds.DOWNLOADS to LIST,
            AutoIds.DL_BOOKS to GRID_BOOKS,
            AutoIds.DL_ALBUMS to GRID_BOOKS,
            AutoIds.BOOKS to LIST,
            AutoIds.SERMONS to LIST,
            AutoIds.SERMONS_BY_PREACHER to LIST,
            AutoIds.ALBUMS_ALL to GRID_BOOKS,
            AutoIds.ARTISTS to LIST,
            AutoIds.BOOKS_RECENT to GRID_BOOKS,
            AutoIds.BOOKS_SERIES to GRID_BOOKS,
            AutoIds.MUSIC to LIST,
            AutoIds.ALBUMS to GRID_BOOKS,
            AutoIds.PLAYLISTS to GRID_BOOKS,
            AutoIds.PODCASTS to LIST,
            AutoIds.SHOWS to GRID_BOOKS,
        )
    }
}
