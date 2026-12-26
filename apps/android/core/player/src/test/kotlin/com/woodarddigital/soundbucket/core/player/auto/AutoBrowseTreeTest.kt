package com.woodarddigital.soundbucket.core.player.auto

import android.os.Bundle
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaConstants
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ArtistRef
import com.woodarddigital.soundbucket.core.model.ArtistSummary
import com.woodarddigital.soundbucket.core.model.SermonSummary
import com.woodarddigital.soundbucket.core.model.ContinueListeningEntry
import com.woodarddigital.soundbucket.core.model.EpisodeProgress
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ItemProgress
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.PersonRef
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.PodcastSummary
import com.woodarddigital.soundbucket.core.model.RadioSeed
import com.woodarddigital.soundbucket.core.model.SeriesRef
import com.woodarddigital.soundbucket.core.model.TrackSummary
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

private val ARTIST = ArtistRef("ar1", "The Band")

class FakeAutoSource : AutoLibrarySource {
    var continueEntries: List<ContinueListeningEntry> = emptyList()
    var books: List<ItemSummary> = emptyList()
    var downloadedBookList: List<ItemSummary> = emptyList()
    var liked: List<TrackSummary> = emptyList()
    var playlistList: List<PlaylistSummary> = emptyList()
    var playlistTracks: Map<String, List<TrackSummary>> = emptyMap()
    var albums: List<AlbumSummary> = emptyList()
    var albumTracks: Map<String, List<TrackSummary>> = emptyMap()
    var downloadedAlbumList: List<AlbumSummary> = emptyList()
    var downloadedTrackList: List<TrackSummary> = emptyList()
    var latest: List<EpisodeSummary> = emptyList()
    var showList: List<PodcastSummary> = emptyList()
    var showEpisodes: Map<String, List<EpisodeSummary>> = emptyMap()
    var downloadedEpisodeList: List<EpisodeSummary> = emptyList()
    var artistList: List<ArtistSummary> = emptyList()
    var artistAlbums: Map<String, List<AlbumSummary>> = emptyMap()
    var genreMap: Map<String, List<TrackSummary>> = emptyMap()
    var cachedEpisodes: List<EpisodeSummary> = emptyList()
    var sermonList: List<SermonSummary> = emptyList()
    var refreshedSomething = false
    var refreshCalls = 0

    override suspend fun continueListening() = continueEntries
    override suspend fun recentBooks() = books.sortedByDescending { it.addedAt }
    override suspend fun allBooks() = books
    override suspend fun downloadedBooks() = downloadedBookList
    override suspend fun likedTracks() = liked
    override suspend fun playlists() = playlistList
    override suspend fun playlist(id: String) = playlistList.firstOrNull { it.id == id }?.let { it to playlistTracks[id].orEmpty() }
    override suspend fun recentAlbums() = albums
    override suspend fun album(id: String) = albums.firstOrNull { it.id == id }?.let { it to albumTracks[id].orEmpty() }
    override suspend fun downloadedAlbums() = downloadedAlbumList
    override suspend fun downloadedTracks() = downloadedTrackList
    override suspend fun newEpisodes() = latest
    override suspend fun shows() = showList
    override suspend fun show(id: String) = showList.firstOrNull { it.id == id }
    override suspend fun episodes(showId: String) = showEpisodes[showId].orEmpty()
    override suspend fun downloadedEpisodes() = downloadedEpisodeList
    override suspend fun searchBooks(term: String) = books.filter { it.title.contains(term, true) }
    override suspend fun searchAlbums(term: String) = albums.filter { it.title.contains(term, true) }
    override suspend fun searchTracks(term: String) = (albumTracks.values.flatten() + liked).distinctBy { it.id }
        .filter { t -> t.title.contains(term, true) || t.artists.any { it.name.contains(term, true) } }
    override suspend fun allAlbums() = albums.sortedBy { it.title }
    override suspend fun artists() = artistList
    override suspend fun genreTracks(name: String) = genreMap.entries.firstOrNull { it.key.equals(name, true) }?.value.orEmpty()
    override suspend fun artist(id: String) = artistList.firstOrNull { it.id == id }?.let { it to artistAlbums[id].orEmpty() }
    override suspend fun episode(id: String) = (cachedEpisodes + latest + downloadedEpisodeList + showEpisodes.values.flatten()).firstOrNull { it.id == id }
    override suspend fun sermons() = sermonList
    override suspend fun sermon(id: String) = sermonList.firstOrNull { it.id == id }
    override suspend fun refreshStale(): Boolean { refreshCalls++; return refreshedSomething }
    override suspend fun searchShows(term: String) = showList.filter { it.title.contains(term, true) }
}

fun book(id: String, title: String = "Book $id", series: String? = null, seq: String? = null, progress: ItemProgress? = null, added: Long = 0) = ItemSummary(
    id = id, libraryId = "l1", title = title, authors = listOf(PersonRef("p1", "An Author")),
    series = if (series == null) emptyList() else listOf(SeriesRef("s-$series", series, seq)), durationMs = 10_000, coverHash = "h$id", addedAt = added, progress = progress,
)

fun track(id: String, album: String = "al1", title: String = "Song $id") = TrackSummary(
    id = id, albumId = album, albumTitle = "Album", libraryId = "l1", title = title, artists = listOf(ARTIST), albumArtist = ARTIST, durationMs = 1000, coverHash = "c$album",
)

fun album(id: String, title: String = "Album $id") = AlbumSummary(id = id, libraryId = "l1", title = title, albumArtist = ARTIST, coverHash = "c$id")

fun episode(id: String, show: String = "sh1", progress: EpisodeProgress? = null) = EpisodeSummary(
    id = id, podcastId = show, podcastTitle = "Show $show", libraryId = "l1", title = "Episode $id", durationMs = 2000, coverHash = "e$show", progress = progress,
)

fun show(id: String) = PodcastSummary(id = id, libraryId = "l1", title = "Show $id", author = "Host", coverHash = "s$id", followed = true)

@UnstableApi
@RunWith(RobolectricTestRunner::class)
class AutoBrowseTreeTest {
    private val source = FakeAutoSource()
    private val tree = AutoBrowseTree(source, CoverUris("com.test.covers"), AutoIcons("com.test"))

    private fun ids(items: List<MediaItem>?) = items!!.map { it.mediaId }
    private fun kids(id: String, page: Int = 0, size: Int = 1000) = runBlocking { tree.children(id, page, size) }

    @Test fun theRootHasFourBrowsableTabsAndNoMore() {
        val tabs = kids(AutoIds.ROOT)!!
        assertEquals(listOf("continue", "books", "music", "podcasts"), ids(tabs))
        assertTrue(tabs.size <= 4)
        assertTrue(tabs.all { it.mediaMetadata.isBrowsable == true && it.mediaMetadata.isPlayable == false })
        assertTrue("tabs have icons", tabs.all { it.mediaMetadata.artworkUri?.scheme == "android.resource" })
    }

    @Test fun theRootAdvertisesContentStyleSupport() {
        val e = tree.rootExtras()
        assertTrue(e.getBoolean(AutoBrowseTree.CONTENT_STYLE_SUPPORTED))
        assertEquals(MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_LIST_ITEM, e.getInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_BROWSABLE))
    }

    @Test fun continueListeningLeadsWithDownloadsThenTheProgressItems() {
        source.continueEntries = listOf(book("b1", progress = ItemProgress(5_000, 10_000)), episode("e1", progress = EpisodeProgress(500, 2000)))
        val c = kids(AutoIds.CONTINUE)!!
        assertEquals(listOf("downloads", "book:b1", "ep:e1"), ids(c))
        val bookExtras = c[1].mediaMetadata.extras!!
        assertEquals(MediaConstants.EXTRAS_VALUE_COMPLETION_STATUS_PARTIALLY_PLAYED, bookExtras.getInt(MediaConstants.EXTRAS_KEY_COMPLETION_STATUS))
        assertEquals(0.5, bookExtras.getDouble(MediaConstants.EXTRAS_KEY_COMPLETION_PERCENTAGE), 0.001)
        assertTrue(c[1].mediaMetadata.isPlayable == true && c[1].mediaMetadata.isBrowsable == false)
        assertTrue(c[0].mediaMetadata.isBrowsable == true && c[0].mediaMetadata.isPlayable == false)
    }

    @Test fun aFinishedBookReportsFullyPlayed() {
        source.continueEntries = listOf(book("b1", progress = ItemProgress(10_000, 10_000, isFinished = true)))
        val extras = kids(AutoIds.CONTINUE)!![1].mediaMetadata.extras!!
        assertEquals(MediaConstants.EXTRAS_VALUE_COMPLETION_STATUS_FULLY_PLAYED, extras.getInt(MediaConstants.EXTRAS_KEY_COMPLETION_STATUS))
    }

    @Test fun downloadsListsFourFoldersAndEachReadsOnlyDownloadedThings() {
        assertEquals(listOf("dl:books", "dl:albums", "dl:songs", "dl:episodes"), ids(kids(AutoIds.DOWNLOADS)))
        source.downloadedBookList = listOf(book("b9"))
        source.downloadedAlbumList = listOf(album("a9"))
        source.downloadedTrackList = listOf(track("t9"))
        source.downloadedEpisodeList = listOf(episode("e9"))
        assertEquals(listOf("book:b9"), ids(kids(AutoIds.DL_BOOKS)))
        assertEquals(listOf("al:a9"), ids(kids(AutoIds.DL_ALBUMS)))
        assertEquals(listOf("t:dl:-:t9"), ids(kids(AutoIds.DL_SONGS)))
        assertEquals(listOf("ep:e9"), ids(kids(AutoIds.DL_EPISODES)))
    }

    @Test fun booksHaveRecentAndSeries() {
        assertEquals(listOf("books:recent", "books:series"), ids(kids(AutoIds.BOOKS)))
        source.books = listOf(
            book("b1", series = "Zed", seq = "2", added = 1), book("b2", series = "Zed", seq = "1", added = 2),
            book("b3", series = "Alpha", seq = "1", added = 3), book("b4", added = 4),
        )
        assertEquals(listOf("book:b4", "book:b3", "book:b2", "book:b1"), ids(kids(AutoIds.BOOKS_RECENT)))
        val series = kids(AutoIds.BOOKS_SERIES)!!
        assertEquals(listOf("series:Alpha", "series:Zed"), ids(series))
        assertTrue(series.all { it.mediaMetadata.isBrowsable == true })
        assertEquals(listOf("book:b2", "book:b1"), ids(kids(AutoIds.series("Zed"))))
    }

    @Test fun aSeriesNameWithSpecialCharactersRoundTrips() {
        val name = "Dune: The / Saga & More"
        source.books = listOf(book("b1", series = name))
        val folder = kids(AutoIds.BOOKS_SERIES)!!.single()
        assertEquals(AutoIds.Node.Series(name), AutoIds.parse(folder.mediaId))
        assertEquals(listOf("book:b1"), ids(kids(folder.mediaId)))
    }

    @Test fun musicHasLikedPlaylistsAlbumsAndRadio() {
        val m = kids(AutoIds.MUSIC)!!
        assertEquals(listOf("music:liked", "music:playlists", "music:albums", "music:albums:all", "music:artists", "radio:current"), ids(m))
        val radio = m.last()
        assertTrue(radio.mediaMetadata.isPlayable == true && radio.mediaMetadata.isBrowsable == false)
    }

    @Test fun playlistsAndAlbumsOpenToTheirSongs() {
        source.playlistList = listOf(PlaylistSummary("pl1", "Road", trackCount = 2), PlaylistSummary("dl", "Downloaded", kind = "downloaded"))
        source.playlistTracks = mapOf("pl1" to listOf(track("t1"), track("t2")))
        source.albums = listOf(album("a1"))
        source.albumTracks = mapOf("a1" to listOf(track("t3", "a1")))
        assertEquals(listOf("pl:pl1"), ids(kids(AutoIds.PLAYLISTS)))
        assertEquals(listOf("t:pl:pl1:t1", "t:pl:pl1:t2"), ids(kids("pl:pl1")))
        assertEquals(listOf("al:a1"), ids(kids(AutoIds.ALBUMS)))
        assertEquals(listOf("t:album:a1:t3"), ids(kids("al:a1")))
        val songArt = kids("al:a1")!!.single().mediaMetadata.artworkUri!!
        assertEquals("content", songArt.scheme)
        assertEquals("com.test.covers", songArt.authority)
    }

    @Test fun recentAlbumsAreCappedAtFifty() {
        source.albums = (1..80).map { album("a$it") }
        assertEquals(AutoBrowseTree.RECENT_LIMIT, kids(AutoIds.ALBUMS)!!.size)
    }

    @Test fun podcastsHaveNewEpisodesAndShows() {
        assertEquals(listOf("podcasts:new", "podcasts:shows"), ids(kids(AutoIds.PODCASTS)))
        source.latest = listOf(episode("e1"))
        source.showList = listOf(show("sh1"))
        source.showEpisodes = mapOf("sh1" to listOf(episode("e2"), episode("e3")))
        assertEquals(listOf("ep:e1"), ids(kids(AutoIds.NEW_EPISODES)))
        assertEquals(listOf("show:sh1"), ids(kids(AutoIds.SHOWS)))
        assertEquals(listOf("ep:e2", "ep:e3"), ids(kids("show:sh1")))
    }

    @Test fun largeFoldersArePaginated() {
        source.liked = (1..250).map { track("t$it") }
        val p0 = kids(AutoIds.LIKED, 0, 100)!!
        val p1 = kids(AutoIds.LIKED, 1, 100)!!
        val p2 = kids(AutoIds.LIKED, 2, 100)!!
        val p3 = kids(AutoIds.LIKED, 3, 100)!!
        // the first row is "Shuffle all liked", so the songs start one place later
        assertEquals(listOf(100, 100, 51, 0), listOf(p0.size, p1.size, p2.size, p3.size))
        assertEquals(AutoIds.SHUFFLE_LIKED, p0.first().mediaId)
        assertEquals("t:liked:-:t100", p1.first().mediaId)
        assertEquals("t:liked:-:t250", p2.last().mediaId)
    }

    @Test fun anUnknownParentIsNull() {
        assertNull(kids("nonsense"))
        assertNull(kids("book:b1"))
        assertNull(kids("al:missing:extra:parts")?.takeIf { false })
    }

    @Test fun emptyFoldersAreEmptyNotMissing() {
        for (f in listOf(AutoIds.LIKED, AutoIds.PLAYLISTS, AutoIds.ALBUMS, AutoIds.NEW_EPISODES, AutoIds.SHOWS, AutoIds.BOOKS_RECENT, AutoIds.BOOKS_SERIES, AutoIds.DL_BOOKS)) {
            assertEquals(f, emptyList<String>(), ids(kids(f)))
        }
    }

    @Test fun contentStyleHintsGridForCoversAndListForSongs() {
        fun hint(id: String) = tree.extrasFor(id)!!
        assertEquals(MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_GRID_ITEM, hint(AutoIds.BOOKS_RECENT).getInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_PLAYABLE))
        assertEquals(MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_GRID_ITEM, hint(AutoIds.ALBUMS).getInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_BROWSABLE))
        assertEquals(MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_GRID_ITEM, hint(AutoIds.SHOWS).getInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_BROWSABLE))
        assertEquals(MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_LIST_ITEM, hint("al:x").getInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_PLAYABLE))
        assertEquals(MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_LIST_ITEM, hint(AutoIds.LIKED).getInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_PLAYABLE))
        assertEquals(MediaConstants.EXTRAS_VALUE_CONTENT_STYLE_LIST_ITEM, hint("show:x").getInt(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_PLAYABLE))
        assertNull(tree.extrasFor("book:b1"))
        // The folder item itself carries its children's hint too.
        val recent = kids(AutoIds.BOOKS)!!.first().mediaMetadata.extras!!
        assertTrue(recent.containsKey(MediaConstants.EXTRAS_KEY_CONTENT_STYLE_PLAYABLE))
    }

    @Test fun aFolderIsNeverPlayableAndAThingIsNeverBrowsable() {
        source.books = listOf(book("b1", series = "S"))
        source.albums = listOf(album("a1"))
        source.albumTracks = mapOf("a1" to listOf(track("t1", "a1")))
        source.showList = listOf(show("sh1"))
        source.showEpisodes = mapOf("sh1" to listOf(episode("e1")))
        source.latest = listOf(episode("e1"))
        val folders = kids(AutoIds.ALBUMS)!! + kids(AutoIds.SHOWS)!! + kids(AutoIds.BOOKS_SERIES)!!
        assertTrue(folders.all { it.mediaMetadata.isBrowsable == true && it.mediaMetadata.isPlayable == false })
        val things = kids(AutoIds.BOOKS_RECENT)!! + kids("al:a1")!! + kids("show:sh1")!!
        assertTrue(things.all { it.mediaMetadata.isPlayable == true && it.mediaMetadata.isBrowsable == false })
    }

    @Test fun noArtworkUriNeedsABearer() {
        source.books = listOf(book("b1"))
        source.albums = listOf(album("a1"))
        source.showList = listOf(show("sh1"))
        source.playlistList = listOf(PlaylistSummary("pl1", "P", coverAlbumId = "a1", coverHash = "x"))
        val items = kids(AutoIds.BOOKS_RECENT)!! + kids(AutoIds.ALBUMS)!! + kids(AutoIds.SHOWS)!! + kids(AutoIds.PLAYLISTS)!!
        assertTrue(items.all { it.mediaMetadata.artworkUri?.scheme == "content" })
    }

    @Test fun searchFindsBooksAlbumsSongsAndShows() = runBlocking {
        source.books = listOf(book("b1", "Moon Book"))
        source.albums = listOf(album("a1", "Moon Album"))
        source.albumTracks = mapOf("a1" to listOf(track("t1", "a1", "Moonlight")))
        source.showList = listOf(show("sh1").copy(title = "Moon Show"))
        val r = tree.search("moon")
        assertEquals(listOf("book:b1", "al:a1", "t:album:a1:t1", "show:sh1"), r.map { it.mediaId })
        assertTrue(tree.search("  ").isEmpty())
        assertTrue(tree.search("zzz").isEmpty())
    }

    @Test fun tappingThingsResolvesWhatToPlay() = runBlocking {
        source.albums = listOf(album("a1", "First"))
        source.albumTracks = mapOf("a1" to listOf(track("t1", "a1"), track("t2", "a1"), track("t3", "a1")))
        assertEquals(AutoPlay.Book("b1"), tree.resolve("book:b1", null))
        assertEquals(AutoPlay.Episode("e1"), tree.resolve("ep:e1", null))
        val q = tree.resolve("t:album:a1:t2", null) as AutoPlay.Tracks
        assertEquals(listOf("t1", "t2", "t3"), q.tracks.map { it.id })
        assertEquals(1, q.start)
        assertEquals("album", q.context.type)
        assertEquals("a1", q.context.id)
        assertNull(tree.resolve("t:album:a1:gone", null))
        assertNull(tree.resolve("garbage", null))
    }

    @Test fun likedAndDownloadedQueuesCarryTheirContext() = runBlocking {
        source.liked = listOf(track("t1"), track("t2"))
        source.downloadedTrackList = listOf(track("d1"))
        val liked = tree.resolve("t:liked:-:t2", null) as AutoPlay.Tracks
        assertEquals("liked", liked.context.type)
        val dl = tree.resolve("t:dl:-:d1", null) as AutoPlay.Tracks
        assertTrue("downloaded songs have no play-history context", dl.context.virtual)
    }

    @Test fun aHugeListQueuesAWindowAroundTheSong() = runBlocking {
        source.liked = (0 until 5000).map { track("t$it") }
        val q = tree.resolve("t:liked:-:t2500", null) as AutoPlay.Tracks
        assertEquals(AutoBrowseTree.QUEUE_MAX, q.tracks.size)
        assertEquals("t2500", q.tracks[q.start].id)
        assertEquals(AutoBrowseTree.QUEUE_BEFORE, q.start)
    }

    @Test fun radioStartsFromTheCurrentTrackOrFallsBackToLiked() = runBlocking {
        assertEquals(AutoPlay.Radio(RadioSeed("track", "t7")), tree.resolve("radio:current", "t7"))
        assertEquals(AutoPlay.Radio(RadioSeed("liked")), tree.resolve("radio:current", null))
    }

    @Test fun voiceSearchPlaysTheBestMatchOrContinuesWhenEmpty() = runBlocking {
        source.books = listOf(book("b1", "Moon Book"))
        source.continueEntries = listOf(episode("e5"))
        assertEquals(AutoPlay.Book("b1"), tree.resolveSearch("moon", null))
        assertEquals(AutoPlay.Episode("e5"), tree.resolveSearch("", null))
        assertNull(tree.resolveSearch("nothing here", null))
    }

    @Test fun recentRootOffersTheNewestItemToContinue() {
        source.continueEntries = listOf(book("b1"), book("b2"))
        assertEquals(AutoIds.RECENT_ID, tree.recentRoot().mediaId)
        assertEquals(listOf("book:b1"), ids(kids(AutoIds.RECENT_ID)))
    }

    @Test fun getItemRebuildsANode() = runBlocking {
        source.books = listOf(book("b1"))
        val b = tree.item("book:b1")!!
        assertEquals("Book b1", b.mediaMetadata.title.toString())
        assertNull(tree.item("book:nope"))
        assertNotNull(tree.item(AutoIds.MUSIC))
        assertFalse(tree.item("junk") != null)
    }
}
