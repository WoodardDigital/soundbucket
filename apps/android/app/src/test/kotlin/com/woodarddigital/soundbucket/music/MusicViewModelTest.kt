package com.woodarddigital.soundbucket.music

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.lifecycle.SavedStateHandle
import com.woodarddigital.soundbucket.core.data.LikedList
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.PageInfo
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.database.dao.AlbumSort
import com.woodarddigital.soundbucket.core.database.dao.LikedSort
import com.woodarddigital.soundbucket.core.database.dao.TrackSort
import com.woodarddigital.soundbucket.core.model.MusicHomeRow
import com.woodarddigital.soundbucket.core.model.UserPreferences
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import com.woodarddigital.soundbucket.music.MusicFixtures as F

@OptIn(ExperimentalCoroutinesApi::class)
class MusicViewModelTest {
    @get:Rule val tmp = TemporaryFolder()
    private val io = CoroutineScope(Dispatchers.Unconfined + SupervisorJob())
    private val watchers = CoroutineScope(Dispatchers.Unconfined + SupervisorJob())

    private lateinit var repo: FakeMusicRepository
    private lateinit var me: FakeMeRepository
    private lateinit var prefs: UiPrefs
    private var n = 0

    @Before fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        repo = FakeMusicRepository()
        me = FakeMeRepository(MeSnapshot(libraries = F.musicLibraries, preferences = UserPreferences()))
        prefs = newPrefs()
    }

    @After fun tearDown() {
        watchers.cancel()
        io.cancel()
        Dispatchers.resetMain()
    }

    private fun newPrefs(name: String = "ui_prefs"): UiPrefs =
        UiPrefs(PreferenceDataStoreFactory.create(scope = io) { File(tmp.root, "$name.preferences_pb") })

    private fun root(tab: String? = null, ui: UiPrefs = prefs) =
        MusicRootViewModel(repo, me, ui, SavedStateHandle(if (tab == null) emptyMap() else mapOf("tab" to tab)))

    /** Keeps the state flow hot (WhileSubscribed) while [block] runs. */
    private fun <S> StateFlow<S>.hot(): Job = watchers.launch { collect { } }

    private fun <T> run(block: suspend () -> T): T = runBlocking { withTimeout(10_000) { block() } }

    // --- root: refresh ---

    @Test fun openingRefreshesTheOverviewWithoutForcing() = run {
        val vm = root()
        vm.state.hot()
        assertEquals(1, me.refreshCalls)
        assertTrue("refreshHome(force=false)" in repo.calls)
        assertTrue("refreshPlaylists(force=false)" in repo.calls)
        assertTrue("refreshAlbums(force=false,lib=null,sort=ADDED)" in repo.calls)
        assertFalse(repo.calls.any { "force=true" in it })
        assertTrue(vm.state.value.settled)
    }

    @Test fun pullToRefreshForcesTheVisibleTab() = run {
        val vm = root()
        vm.state.hot()
        vm.refresh()
        assertTrue("refreshHome(force=true)" in repo.calls)
        assertTrue("refreshAlbums(force=true,lib=null,sort=ADDED)" in repo.calls)
        assertFalse(vm.state.value.refreshing)
        vm.onTab(MusicTab.SONGS)
        vm.refresh()
        assertTrue("refreshTracks(force=true,lib=null,sort=TITLE)" in repo.calls)
    }

    @Test fun switchingTabsRefreshesThatTab() = run {
        val vm = root()
        vm.state.hot()
        vm.onTab(MusicTab.ARTISTS)
        assertTrue("refreshArtists(force=false,lib=null)" in repo.calls)
        vm.onTab(MusicTab.GENRES)
        assertTrue("refreshGenres(force=false,lib=null)" in repo.calls)
        vm.onTab(MusicTab.SONGS)
        assertTrue("refreshTracks(force=false,lib=null,sort=TITLE)" in repo.calls)
        assertEquals(MusicTab.SONGS, vm.state.value.tab)
    }

    // --- root: offline and error keep what is cached ---

    @Test fun offlineKeepsCachedAlbumsAndAddsANotice() = run {
        repo.albums.value = F.albums
        repo.playlists.value = F.playlists
        repo.defaultOutcome = RefreshResult.Offline
        val vm = root()
        vm.state.hot()
        val s = vm.state.value
        assertEquals(F.albums, s.albums)
        assertEquals(Notice.Offline, s.notice)
        assertFalse(s.sectionEmpty)
    }

    @Test fun serverErrorKeepsCacheWithAFailedNotice() = run {
        repo.artists.value = F.artists
        repo.defaultOutcome = RefreshResult.Error("server_error", "boom", 500)
        val vm = root("artists")
        vm.state.hot()
        assertEquals(F.artists, vm.state.value.artists)
        assertEquals(Notice.Failed("Couldn't load artists."), vm.state.value.notice)
    }

    @Test fun errorWithNothingCachedIsAnEmptySectionWithANotice() = run {
        repo.defaultOutcome = RefreshResult.Error("server_error", "boom", 500)
        val vm = root("genres")
        vm.state.hot()
        val s = vm.state.value
        assertTrue(s.sectionEmpty && s.settled && !s.loading)
        assertEquals(Notice.Failed("Couldn't load genres."), s.notice)
    }

    @Test fun retryForcesAndClearsTheNotice() = run {
        repo.defaultOutcome = RefreshResult.Error("server_error", "boom", 500)
        val vm = root("songs")
        vm.state.hot()
        repo.defaultOutcome = RefreshResult.Ok()
        vm.retry()
        assertTrue("refreshTracks(force=true,lib=null,sort=TITLE)" in repo.calls)
        assertNull(vm.state.value.notice)
    }

    // --- root: tab, library, sorts ---

    @Test fun tabComesFromTheRouteArgumentThenThePreference() = run {
        me.snapshotFlow.value = MeSnapshot(libraries = F.musicLibraries, preferences = UserPreferences(musicView = "artists"))
        assertEquals(MusicTab.SONGS, root("songs").also { it.state.hot() }.state.value.tab)
        assertEquals(MusicTab.ARTISTS, root().also { it.state.hot() }.state.value.tab)
        assertEquals(MusicTab.PLAYLISTS, root("playlists").also { it.state.hot() }.state.value.tab)
        val vm = root()
        vm.state.hot()
        vm.onTab(MusicTab.GENRES)
        assertEquals(MusicTab.GENRES, vm.state.value.tab)
    }

    @Test fun defaultLibraryFiltersEverythingUntilPicked() = run {
        me.snapshotFlow.value = MeSnapshot(libraries = F.musicLibraries, preferences = UserPreferences(musicLibrary = "m2"))
        val vm = root()
        vm.state.hot()
        assertEquals("m2", vm.state.value.libraryId)
        assertEquals("m2", repo.lastAlbumQuery?.libraryId)
        assertTrue("refreshAlbums(force=false,lib=m2,sort=ADDED)" in repo.calls)
        assertTrue(vm.state.value.showLibrarySwitcher)
        vm.onLibrary(null)
        assertNull(vm.state.value.libraryId)
        assertTrue("refreshAlbums(force=false,lib=null,sort=ADDED)" in repo.calls)
        vm.onTab(MusicTab.GENRES)
        vm.onLibrary("m1")
        assertTrue("refreshGenres(force=false,lib=m1)" in repo.calls)
    }

    @Test fun switcherHiddenWithASingleLibrary() = run {
        me.snapshotFlow.value = MeSnapshot(libraries = listOf(F.musicLibraries[0]))
        val vm = root()
        vm.state.hot()
        assertFalse(vm.state.value.showLibrarySwitcher)
    }

    @Test fun albumSortIsPersistedAndAppliedToTheQuery() = run {
        val vm = root()
        vm.state.hot()
        vm.onAlbumSort(AlbumSort.TITLE)
        withTimeout(5_000) { vm.state.first { it.albumSort == AlbumSort.TITLE } }
        assertTrue("refreshAlbums(force=false,lib=null,sort=TITLE)" in repo.calls)
        assertEquals(AlbumSort.TITLE, repo.lastAlbumQuery?.sort)
        assertFalse(repo.lastAlbumQuery!!.descending)
        // A new view model (a new app start) reads it back.
        val again = root()
        again.state.hot()
        assertEquals(AlbumSort.TITLE, withTimeout(5_000) { again.state.first { it.albumSort == AlbumSort.TITLE } }.albumSort)
    }

    @Test fun songSortIsPersistedAndAppliedToTheQuery() = run {
        val vm = root("songs")
        vm.state.hot()
        vm.onSongSort(TrackSort.ADDED)
        withTimeout(5_000) { vm.state.first { it.songSort == TrackSort.ADDED } }
        assertEquals(TrackSort.ADDED, repo.lastTrackQuery?.sort)
        assertTrue(repo.lastTrackQuery!!.descending)
        assertEquals(TrackSort.ADDED, prefs.songSort.first())
    }

    @Test fun prefsDefaultsAreRecentlyAddedAndTitle() = run {
        assertEquals(AlbumSort.ADDED, prefs.albumSort.first())
        assertEquals(TrackSort.TITLE, prefs.songSort.first())
    }

    // --- root: paging ---

    @Test fun loadMoreOnTheOverviewPagesAlbumsOnlyWhenThereIsMore() = run {
        repo.albums.value = F.albums
        repo.albumsPage.value = PageInfo(total = 120, loaded = 50)
        val vm = root()
        vm.state.hot()
        assertTrue(vm.state.value.albumsHasMore)
        vm.loadMore()
        assertEquals(1, repo.count("loadMoreAlbums"))
        repo.albumsPage.value = PageInfo(total = 50, loaded = 50)
        vm.loadMore()
        assertEquals(1, repo.count("loadMoreAlbums"))
        assertFalse(vm.state.value.loadingMore)
    }

    @Test fun loadMoreFollowsTheTab() = run {
        repo.artistsPage.value = PageInfo(100, 50)
        repo.tracksPage.value = PageInfo(100, 50)
        val vm = root("artists")
        vm.state.hot()
        vm.loadMore()
        assertEquals(1, repo.count("loadMoreArtists"))
        vm.onTab(MusicTab.SONGS)
        vm.loadMore()
        assertEquals(1, repo.count("loadMoreTracks"))
        vm.onTab(MusicTab.GENRES)
        vm.loadMore()
        assertEquals(0, repo.count("loadMoreAlbums"))
    }

    @Test fun aFailedPageKeepsTheListAndShowsANotice() = run {
        repo.songsAndMore()
        repo.outcomes["loadMoreTracks"] = RefreshResult.Offline
        val vm = root("songs")
        vm.state.hot()
        vm.loadMore()
        assertEquals(F.songs, vm.state.value.songs)
        assertEquals(Notice.Offline, vm.state.value.notice)
    }

    // --- root: data mapping ---

    @Test fun homeRowsWithoutItemsAreFilteredFromState() = run {
        repo.home.value = listOf(MusicHomeRow.Recent(items = emptyList()), MusicHomeRow.Added(items = F.albums.take(2)))
        val vm = root()
        vm.state.hot()
        assertEquals(listOf("added"), vm.state.value.homeRows.map { it.id })
    }

    @Test fun likedIdsReachTheSongsTab() = run {
        repo.tracks.value = F.songs
        repo.likedIds.value = setOf("t1")
        val vm = root("songs")
        vm.state.hot()
        assertEquals(setOf("t1"), vm.state.value.likedIds)
        assertEquals(F.songs, vm.state.value.songs)
    }

    // --- album ---

    @Test fun albumRefreshesOnOpenAndForcesOnPull() = run {
        repo.albumDetails.value = mapOf("al1" to F.albumDetail)
        val vm = AlbumViewModel(repo, SavedStateHandle(mapOf("id" to "al1")))
        vm.state.hot()
        assertTrue("refreshAlbum(al1,force=false)" in repo.calls)
        assertEquals(F.albumDetail, (vm.state.value.load as DetailState.Ready).data)
        vm.refresh()
        assertTrue("refreshAlbum(al1,force=true)" in repo.calls)
        assertFalse(vm.state.value.refreshing)
    }

    @Test fun albumOfflineKeepsTheCopyAndWithoutOneSaysSo() = run {
        repo.defaultOutcome = RefreshResult.Offline
        val none = AlbumViewModel(repo, SavedStateHandle(mapOf("id" to "al1")))
        none.state.hot()
        assertEquals(DetailState.OfflineUncached, none.state.value.load)
        repo.albumDetails.value = mapOf("al1" to F.albumDetail)
        val cached = AlbumViewModel(repo, SavedStateHandle(mapOf("id" to "al1")))
        cached.state.hot()
        assertEquals(DetailState.Ready(F.albumDetail, Notice.Offline), cached.state.value.load)
    }

    @Test fun albumNotFoundAndFailure() = run {
        repo.defaultOutcome = RefreshResult.Error("not_found", "nope", 404)
        val missing = AlbumViewModel(repo, SavedStateHandle(mapOf("id" to "zz")))
        missing.state.hot()
        assertEquals(DetailState.NotFound, missing.state.value.load)
        repo.defaultOutcome = RefreshResult.Error("server_error", "boom", 500)
        val broken = AlbumViewModel(repo, SavedStateHandle(mapOf("id" to "zz")))
        broken.state.hot()
        assertEquals(DetailState.Failed("Couldn't load this album"), broken.state.value.load)
        repo.defaultOutcome = RefreshResult.Ok()
        broken.retry()
        assertTrue("refreshAlbum(zz,force=true)" in repo.calls)
    }

    @Test fun anAlbumRowFromAListIsNotACachedAlbum() = run {
        repo.defaultOutcome = RefreshResult.Offline
        repo.albumDetails.value = mapOf("al1" to F.albumDetail.copy(tracks = emptyList()))
        val vm = AlbumViewModel(repo, SavedStateHandle(mapOf("id" to "al1")))
        vm.state.hot()
        assertEquals(DetailState.OfflineUncached, vm.state.value.load)
    }

    // --- artist, genre, playlist ---

    @Test fun artistRefreshesAndMapsNotFound() = run {
        repo.defaultOutcome = RefreshResult.Error("not_found", "nope", 404)
        val vm = ArtistViewModel(repo, SavedStateHandle(mapOf("id" to "ar9")))
        vm.state.hot()
        assertTrue("refreshArtist(ar9,force=false)" in repo.calls)
        assertEquals(DetailState.NotFound, vm.state.value.load)
    }

    @Test fun genrePagesSongsOnlyWhenThereIsMore() = run {
        repo.genreDetails.value = mapOf("g1" to F.genreDetail)
        repo.genrePage.value = PageInfo(41, 6)
        val vm = GenreViewModel(repo, SavedStateHandle(mapOf("id" to "g1")))
        vm.state.hot()
        assertTrue("refreshGenre(g1,force=false)" in repo.calls)
        assertTrue(vm.state.value.hasMore)
        vm.loadMore()
        assertEquals(1, repo.count("loadMoreGenreTracks"))
        repo.genrePage.value = PageInfo(41, 41)
        vm.loadMore()
        assertEquals(1, repo.count("loadMoreGenreTracks"))
        vm.refresh()
        assertTrue("refreshGenre(g1,force=true)" in repo.calls)
    }

    @Test fun genreOfflineWithoutCacheAndErrorMapping() = run {
        repo.defaultOutcome = RefreshResult.Offline
        val vm = GenreViewModel(repo, SavedStateHandle(mapOf("id" to "g1")))
        vm.state.hot()
        assertEquals(DetailState.OfflineUncached, vm.state.value.load)
        repo.defaultOutcome = RefreshResult.Error("server_error", "boom", 500)
        val failed = GenreViewModel(repo, SavedStateHandle(mapOf("id" to "g1")))
        failed.state.hot()
        assertEquals(DetailState.Failed("Couldn't load this genre"), failed.state.value.load)
    }

    @Test fun playlistRefreshesAndShowsCachedCopyOffline() = run {
        repo.defaultOutcome = RefreshResult.Offline
        repo.playlistDetails.value = mapOf("p1" to F.manualPlaylist)
        val vm = PlaylistViewModel(repo, SavedStateHandle(mapOf("id" to "p1")))
        vm.state.hot()
        assertTrue("refreshPlaylist(p1,force=false)" in repo.calls)
        assertEquals(DetailState.Ready(F.manualPlaylist, Notice.Offline), vm.state.value.load)
        vm.refresh()
        assertTrue("refreshPlaylist(p1,force=true)" in repo.calls)
    }

    @Test fun playlistNotFound() = run {
        repo.defaultOutcome = RefreshResult.Error("not_found", "nope", 404)
        val vm = PlaylistViewModel(repo, SavedStateHandle(mapOf("id" to "zz")))
        vm.state.hot()
        assertEquals(DetailState.NotFound, vm.state.value.load)
    }

    // --- offline mode (A3): downloads ---

    private fun rootOffline(network: com.woodarddigital.soundbucket.books.FakeNetwork, tab: String? = null) =
        MusicRootViewModel(repo, me, prefs, SavedStateHandle(if (tab == null) emptyMap() else mapOf("tab" to tab)), network)

    @Test fun aDownloadedPlaylistCardAppearsWhenTracksAreOnThePhone() = run {
        repo.downloadedTracks.value = listOf(F.track(1), F.track(2))
        val vm = root()
        vm.state.hot()
        val card = vm.state.value.playlists.single { it.kind == DOWNLOADED_PLAYLIST_ID }
        assertEquals(DOWNLOADED_PLAYLIST_ID, card.id)
        assertEquals(2, card.trackCount)
        assertEquals("2 songs · On this phone", playlistSub(card))
    }

    @Test fun noDownloadedCardWhileNothingIsDownloaded() = run {
        val vm = root()
        vm.state.hot()
        assertTrue(vm.state.value.playlists.none { it.kind == DOWNLOADED_PLAYLIST_ID })
    }

    @Test fun offlineTheOverviewListsOnlyDownloadedAlbumsAndTheDownloadedPlaylist() = run {
        repo.playlists.value = listOf(F.manualPlaylist.toSummary())
        repo.albums.value = F.albums
        repo.downloadedAlbums.value = listOf(F.albums[1])
        repo.downloadedTracks.value = listOf(F.track(1))
        val net = com.woodarddigital.soundbucket.books.FakeNetwork(false)
        val vm = rootOffline(net)
        vm.state.hot()
        assertEquals(listOf(F.albums[1].id), vm.state.value.albums.map { it.id })
        assertEquals(listOf(DOWNLOADED_PLAYLIST_ID), vm.state.value.playlists.map { it.id })
        assertTrue(vm.state.value.homeRows.isEmpty())
    }

    @Test fun offlineTheSongsTabListsOnlyDownloadedTracksAndComesBackOnline() = run {
        repo.tracks.value = listOf(F.track(1), F.track(2), F.track(3))
        repo.downloadedTracks.value = listOf(F.track(2))
        val net = com.woodarddigital.soundbucket.books.FakeNetwork(false)
        val vm = rootOffline(net, tab = "songs")
        vm.state.hot()
        assertEquals(listOf(F.track(2).id), vm.state.value.songs.map { it.id })
        net.flow.value = true
        assertEquals(3, vm.state.value.songs.size)
    }

    @Test fun theDownloadedPlaylistIsBuiltFromTheFilesOnThePhoneAndNeverAsksTheServer() = run {
        repo.downloadedTracks.value = listOf(F.track(1), F.track(2))
        val vm = PlaylistViewModel(repo, SavedStateHandle(mapOf("id" to DOWNLOADED_PLAYLIST_ID)))
        vm.state.hot()
        val ready = vm.state.value.load as DetailState.Ready
        assertEquals("Downloaded", ready.data.name)
        assertEquals(2, ready.data.tracks.size)
        assertTrue(repo.calls.none { it.startsWith("refreshPlaylist") })
        // a track downloaded later shows up
        repo.downloadedTracks.value = listOf(F.track(1), F.track(2), F.track(3))
        assertEquals(3, (vm.state.value.load as DetailState.Ready).data.tracks.size)
    }

    // --- Playlists tab ---

    @Test fun thePlaylistsTabListsSmartLikedAndRegularPlaylistsAndRefreshesThem() = run {
        repo.playlists.value = F.playlists
        repo.downloadedTracks.value = listOf(F.track(1))
        val vm = root("playlists")
        vm.state.hot()
        assertEquals(MusicTab.PLAYLISTS, vm.state.value.tab)
        assertEquals(listOf("liked", "p1", "p2", "p3", DOWNLOADED_PLAYLIST_ID), vm.state.value.playlists.map { it.id })
        assertTrue(vm.state.value.playlists.any { it.kind == "smart" })
        assertTrue("refreshPlaylists(force=false)" in repo.calls)
        assertTrue(vm.state.value.settled)
        vm.refresh()
        assertTrue("refreshPlaylists(force=true)" in repo.calls)
    }

    @Test fun thePlaylistsTabOfflineShowsOnlyTheDownloadedPlaylist() = run {
        repo.playlists.value = F.playlists
        repo.downloadedTracks.value = listOf(F.track(1), F.track(2))
        val vm = rootOffline(com.woodarddigital.soundbucket.books.FakeNetwork(false), tab = "playlists")
        vm.state.hot()
        assertEquals(listOf(DOWNLOADED_PLAYLIST_ID), vm.state.value.playlists.map { it.id })
    }

    @Test fun theMusicViewPreferenceOpensThePlaylistsTab() = run {
        me.snapshotFlow.value = MeSnapshot(libraries = F.musicLibraries, preferences = UserPreferences(musicView = "playlists"))
        assertEquals(MusicTab.PLAYLISTS, root().also { it.state.hot() }.state.value.tab)
        me.snapshotFlow.value = MeSnapshot(libraries = F.musicLibraries, preferences = UserPreferences(musicView = "something-new"))
        assertEquals(MusicTab.OVERVIEW, root().also { it.state.hot() }.state.value.tab)
    }

    // --- artist art ---

    @Test fun artistsTabOfflineSwapsInADownloadedAlbumCover() = run {
        val withArt = F.artists[0].copy(coverAlbumId = "al-remote", coverHash = "hr")
        repo.artists.value = listOf(withArt, F.artists[1])
        repo.downloadedAlbums.value = listOf(F.albums[0]) // by Nina (ar1), cover "h1"
        val net = com.woodarddigital.soundbucket.books.FakeNetwork(true)
        val vm = rootOffline(net, tab = "artists")
        vm.state.hot()
        // Online: the server's cover.
        assertEquals("al-remote", vm.state.value.artists[0].coverAlbumId)
        net.flow.value = false
        assertEquals("al1" to "h1", vm.state.value.artists[0].coverAlbumId to vm.state.value.artists[0].coverHash)
        assertNull(vm.state.value.artists[1].coverAlbumId) // nothing downloaded by the Oslo Tapes: the letter
    }

    @Test fun artistScreenUsesTheSameOfflineCover() = run {
        repo.artistDetails.value = mapOf("ar1" to F.artistDetail.copy(artist = F.artists[0].copy(coverAlbumId = "al-remote", coverHash = "hr")))
        repo.downloadedAlbums.value = listOf(F.albums[3]) // Nina, "h4"
        val net = com.woodarddigital.soundbucket.books.FakeNetwork(false)
        val vm = ArtistViewModel(repo, SavedStateHandle(mapOf("id" to "ar1")), net)
        vm.state.hot()
        val offline = (vm.state.value.load as DetailState.Ready).data.artist
        assertEquals("al4" to "h4", offline.coverAlbumId to offline.coverHash)
        net.flow.value = true
        val online = (vm.state.value.load as DetailState.Ready).data.artist
        assertEquals("al-remote" to "hr", online.coverAlbumId to online.coverHash)
    }

    // --- liked ---

    @Test fun likedRefreshesOnOpenSortResetsOrderAndOrderFlips() = run {
        repo.liked.value = F.likedList
        val vm = LikedViewModel(repo)
        vm.state.hot()
        assertTrue("refreshLiked(force=false,sort=LIKED,desc=true)" in repo.calls)
        assertEquals(LikedSort.LIKED, vm.state.value.query.sort)
        assertTrue(vm.state.value.query.descending)
        vm.onSort(LikedSort.TITLE)
        assertFalse(vm.state.value.query.descending)
        assertTrue("refreshLiked(force=false,sort=TITLE,desc=false)" in repo.calls)
        vm.onOrder(true)
        assertTrue(vm.state.value.query.descending)
        assertEquals(LikedSort.TITLE, vm.state.value.query.sort)
        vm.onSort(LikedSort.LIKED)
        assertTrue(vm.state.value.query.descending)
        vm.refresh()
        assertTrue("refreshLiked(force=true,sort=LIKED,desc=true)" in repo.calls)
    }

    @Test fun likedPagingOfflineAndEmpty() = run {
        repo.liked.value = F.likedList
        repo.likedPage.value = PageInfo(42, 6)
        val vm = LikedViewModel(repo)
        vm.state.hot()
        vm.loadMore()
        assertEquals(1, repo.count("loadMoreLiked"))
        repo.likedPage.value = PageInfo(42, 42)
        vm.loadMore()
        assertEquals(1, repo.count("loadMoreLiked"))

        // Offline with nothing cached.
        val fresh = FakeMusicRepository().apply { defaultOutcome = RefreshResult.Offline }
        val off = LikedViewModel(fresh)
        off.state.hot()
        assertEquals(DetailState.OfflineUncached, off.state.value.load)

        // Fetched and empty is a real empty list, not "never loaded".
        val empty = FakeMusicRepository().apply { liked.value = LikedList(emptyList(), 0, 0, 0) }
        val e = LikedViewModel(empty)
        e.state.hot()
        assertEquals(DetailState.Ready(LikedList(emptyList(), 0, 0, 0), null), e.state.value.load)
    }

    @Test fun likedOfflineKeepsCachedRows() = run {
        repo.liked.value = F.likedList
        repo.defaultOutcome = RefreshResult.Offline
        val vm = LikedViewModel(repo)
        vm.state.hot()
        assertEquals(DetailState.Ready(F.likedList, Notice.Offline), vm.state.value.load)
    }

    private fun FakeMusicRepository.songsAndMore() {
        tracks.value = F.songs
        tracksPage.value = PageInfo(100, 50)
    }
}
