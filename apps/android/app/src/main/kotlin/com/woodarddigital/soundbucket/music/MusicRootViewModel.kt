package com.woodarddigital.soundbucket.music

import com.woodarddigital.soundbucket.shell.NetworkMonitor
import kotlinx.coroutines.flow.flowOf
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.AlbumListQuery
import com.woodarddigital.soundbucket.core.data.ArtistListQuery
import com.woodarddigital.soundbucket.core.data.LibraryKind
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.data.TrackListQuery
import com.woodarddigital.soundbucket.core.database.dao.AlbumSort
import com.woodarddigital.soundbucket.core.database.dao.TrackSort
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ArtistSummary
import com.woodarddigital.soundbucket.core.model.GenreSummary
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.MusicHomeRow
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.TrackSummary
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** The five segments of the Music root. [arg] is the route argument and the account preference value. */
enum class MusicTab(val label: String, val arg: String) {
    OVERVIEW("Overview", "overview"),
    PLAYLISTS("Playlists", "playlists"),
    ARTISTS("Artists", "artists"),
    GENRES("Genres", "genres"),
    SONGS("Songs", "songs"),
}

/**
 * Route argument wins (`albums` is the old name of what is now Overview), then the account's `musicView` preference,
 * then Overview. An argument or preference that names nothing (a value from a newer server, say) falls through.
 */
fun resolveMusicTab(arg: String?, pref: String?): MusicTab {
    if (arg == "albums") return MusicTab.OVERVIEW
    MusicTab.entries.firstOrNull { it.arg == arg }?.let { return it }
    return MusicTab.entries.firstOrNull { it.arg == pref } ?: MusicTab.OVERVIEW
}

/** A library picked on the switcher; [id] null is "All libraries". */
data class LibraryChoice(val id: String?)

/** The picked library if it still exists (or "all"), else the account default, else all libraries (null). */
fun resolveMusicLibrary(chosen: LibraryChoice?, snapshot: MeSnapshot): String? {
    if (chosen != null) {
        if (chosen.id == null) return null
        if (snapshot.musicLibraries.any { it.id == chosen.id }) return chosen.id
    }
    return snapshot.defaultLibrary(LibraryKind.MUSIC)?.id
}

/** Home rows that have something to show, in the server's order. */
fun visibleHomeRows(rows: List<MusicHomeRow>?): List<MusicHomeRow> = rows.orEmpty().filter { row ->
    when (row) {
        is MusicHomeRow.Recent -> row.items.isNotEmpty()
        is MusicHomeRow.JumpBack -> row.items.isNotEmpty()
        is MusicHomeRow.TopMonth -> row.items.isNotEmpty()
        is MusicHomeRow.Added -> row.items.isNotEmpty()
        is MusicHomeRow.Rediscover -> row.items.isNotEmpty()
    }
}

data class MusicRootUiState(
    val tab: MusicTab = MusicTab.OVERVIEW,
    /** Music libraries; the switcher shows only with more than one. */
    val libraries: List<MeLibrary> = emptyList(),
    val libraryId: String? = null,
    val albumSort: AlbumSort = AlbumSort.ADDED,
    val songSort: TrackSort = TrackSort.TITLE,
    val homeRows: List<MusicHomeRow> = emptyList(),
    val playlists: List<PlaylistSummary> = emptyList(),
    val albums: List<AlbumSummary> = emptyList(),
    val albumsHasMore: Boolean = false,
    val artists: List<ArtistSummary> = emptyList(),
    val artistsHasMore: Boolean = false,
    val genres: List<GenreSummary> = emptyList(),
    val songs: List<TrackSummary> = emptyList(),
    val songsHasMore: Boolean = false,
    val likedIds: Set<String> = emptySet(),
    /** The current tab's data has been asked for at least once (with any outcome). */
    val settled: Boolean = false,
    /** Why the last refresh of the current tab failed. Cached content stays visible next to it. */
    val notice: Notice? = null,
    val refreshing: Boolean = false,
    val loadingMore: Boolean = false,
) {
    val showLibrarySwitcher: Boolean get() = libraries.size > 1

    /** Nothing cached for the current tab. */
    val sectionEmpty: Boolean
        get() = when (tab) {
            MusicTab.OVERVIEW -> albums.isEmpty() && playlists.isEmpty() && homeRows.isEmpty()
            MusicTab.PLAYLISTS -> playlists.isEmpty()
            MusicTab.ARTISTS -> artists.isEmpty()
            MusicTab.GENRES -> genres.isEmpty()
            MusicTab.SONGS -> songs.isEmpty()
        }

    /** Show a spinner: nothing cached and the first load has not finished. */
    val loading: Boolean get() = sectionEmpty && !settled
}

/** The id of the virtual "Downloaded" playlist: every track on this phone, local only, never edited. */
const val DOWNLOADED_PLAYLIST_ID = "downloaded"

/** The card for the virtual playlist, or nothing while no track is downloaded. */
internal fun downloadedPlaylist(tracks: List<TrackSummary>): List<PlaylistSummary> =
    if (tracks.isEmpty()) emptyList()
    else listOf(
        PlaylistSummary(
            DOWNLOADED_PLAYLIST_ID, "Downloaded", tracks.size, tracks.sumOf { it.durationMs }, kind = DOWNLOADED_PLAYLIST_ID,
        ),
    )

private object AlwaysOnline : NetworkMonitor {
    override val online: Flow<Boolean> = flowOf(true)
}

@OptIn(ExperimentalCoroutinesApi::class)
@HiltViewModel
class MusicRootViewModel @Inject constructor(
    private val repo: MusicRepository,
    private val me: MeRepository,
    private val prefs: UiPrefs,
    handle: SavedStateHandle,
    private val network: NetworkMonitor,
) : ViewModel() {
    /** For tests that do not care about connectivity: always online. */
    constructor(repo: MusicRepository, me: MeRepository, prefs: UiPrefs, handle: SavedStateHandle) :
        this(repo, me, prefs, handle, AlwaysOnline)

    private val argTab: String? = handle["tab"]

    private val userTab = MutableStateFlow<MusicTab?>(null)
    private val chosenLibrary = MutableStateFlow<LibraryChoice?>(null)
    private val results = MutableStateFlow<Map<String, RefreshResult>>(emptyMap())
    private val refreshing = MutableStateFlow(false)
    private val loadingMore = MutableStateFlow(false)

    private data class View(val tab: MusicTab, val libraryId: String?, val albumSort: AlbumSort, val songSort: TrackSort) {
        val albumQuery get() = AlbumListQuery(libraryId = libraryId, sort = albumSort)
        val artistQuery get() = ArtistListQuery(libraryId = libraryId)
        val songQuery get() = TrackListQuery(libraryId = libraryId, sort = songSort)
        val key: String
            get() = when (tab) {
                MusicTab.OVERVIEW -> "overview:${albumSort.name}"
                MusicTab.PLAYLISTS -> "playlists"
                MusicTab.ARTISTS -> "artists:${libraryId ?: "all"}"
                MusicTab.GENRES -> "genres:${libraryId ?: "all"}"
                MusicTab.SONGS -> "songs:${songSort.name}:${libraryId ?: "all"}"
            }
    }

    private data class Data(
        val home: List<MusicHomeRow> = emptyList(),
        val playlists: List<PlaylistSummary> = emptyList(),
        val albums: List<AlbumSummary> = emptyList(),
        val albumsHasMore: Boolean = false,
        val artists: List<ArtistSummary> = emptyList(),
        val artistsHasMore: Boolean = false,
        val genres: List<GenreSummary> = emptyList(),
        val songs: List<TrackSummary> = emptyList(),
        val songsHasMore: Boolean = false,
        val likedIds: Set<String> = emptySet(),
    )

    private val view: Flow<View> = combine(
        userTab, chosenLibrary, me.snapshot, prefs.albumSort, prefs.songSort,
    ) { picked, library, snapshot, albumSort, songSort ->
        View(
            tab = picked ?: resolveMusicTab(argTab, snapshot.preferences.musicView),
            libraryId = resolveMusicLibrary(library, snapshot),
            albumSort = albumSort,
            songSort = songSort,
        )
    }.distinctUntilChanged()

    private var currentView: View? = null

    private val data: Flow<Pair<View, Data>> = combine(view, network.online.distinctUntilChanged(), ::Pair).flatMapLatest { (v, online) ->
        when (v.tab) {
            MusicTab.OVERVIEW -> if (!online) {
                // Offline: only what is on this phone. The "Downloaded" playlist stands in for every playlist.
                combine(repo.observeDownloadedAlbums(), repo.observeDownloadedTracks()) { albums, tracks ->
                    Data(playlists = downloadedPlaylist(tracks), albums = albums)
                }
            } else combine(
                repo.observeHome(), repo.observePlaylists(), repo.observeAlbums(v.albumQuery), repo.observeAlbumsPaging(v.albumQuery),
                repo.observeDownloadedTracks(),
            ) { home, playlists, albums, page, downloaded ->
                Data(home = visibleHomeRows(home), playlists = playlists + downloadedPlaylist(downloaded), albums = albums, albumsHasMore = page.hasMore)
            }
            MusicTab.PLAYLISTS -> if (!online) {
                // Offline: the "Downloaded" playlist stands in for every playlist, as on Overview.
                repo.observeDownloadedTracks().map { Data(playlists = downloadedPlaylist(it)) }
            } else combine(repo.observePlaylists(), repo.observeDownloadedTracks()) { playlists, downloaded ->
                Data(playlists = playlists + downloadedPlaylist(downloaded))
            }
            MusicTab.ARTISTS -> combine(
                repo.observeArtists(v.artistQuery), repo.observeArtistsPaging(v.artistQuery), repo.observeDownloadedAlbums(),
            ) { a, page, downloaded ->
                Data(artists = withArtistCovers(a, offline = !online, downloaded = downloaded), artistsHasMore = page.hasMore)
            }
            MusicTab.GENRES -> repo.observeGenres(v.libraryId).map { Data(genres = it) }
            MusicTab.SONGS -> if (!online) {
                repo.observeDownloadedTracks().map { Data(songs = it) }
            } else combine(
                repo.observeTracks(v.songQuery), repo.observeTracksPaging(v.songQuery), repo.observeLikedIds(),
            ) { s, page, liked -> Data(songs = s, songsHasMore = page.hasMore, likedIds = liked) }
        }.map { d -> v to d }
    }

    val state: StateFlow<MusicRootUiState> = combine(
        data, results, refreshing, loadingMore, me.snapshot,
    ) { (v, d), res, isRefreshing, isLoadingMore, snapshot ->
        val result = res[v.key]
        MusicRootUiState(
            tab = v.tab,
            libraries = snapshot.musicLibraries,
            libraryId = v.libraryId,
            albumSort = v.albumSort,
            songSort = v.songSort,
            homeRows = d.home,
            playlists = d.playlists,
            albums = d.albums,
            albumsHasMore = d.albumsHasMore,
            artists = d.artists,
            artistsHasMore = d.artistsHasMore,
            genres = d.genres,
            songs = d.songs,
            songsHasMore = d.songsHasMore,
            likedIds = d.likedIds,
            settled = result != null,
            notice = result.toNotice(sectionWhat(v.tab)),
            refreshing = isRefreshing,
            loadingMore = isLoadingMore,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), MusicRootUiState())

    init {
        viewModelScope.launch { runCatching { me.refresh() } }
        viewModelScope.launch {
            // A newer view (tab, library, sort) cancels the load of an older one.
            view.collectLatest { v ->
                currentView = v
                load(v, force = false)
            }
        }
    }

    fun onTab(tab: MusicTab) {
        userTab.value = tab
    }

    /** `null` is "All libraries". */
    fun onLibrary(id: String?) {
        chosenLibrary.value = LibraryChoice(id)
    }

    fun onAlbumSort(sort: AlbumSort) {
        viewModelScope.launch { prefs.setAlbumSort(sort) }
    }

    fun onSongSort(sort: TrackSort) {
        viewModelScope.launch { prefs.setSongSort(sort) }
    }

    /** Pull to refresh: bypasses the TTL for the visible tab. */
    fun refresh() {
        val v = currentView ?: return
        viewModelScope.launch {
            refreshing.value = true
            try {
                load(v, force = true)
            } finally {
                refreshing.value = false
            }
        }
    }

    /** "Try again" after a failed first load. */
    fun retry() {
        val v = currentView ?: return
        results.update { it - v.key }
        viewModelScope.launch { load(v, force = true) }
    }

    /** Called by the list when its end is near. Does nothing while a page is loading or when everything is loaded. */
    fun loadMore() {
        val v = currentView ?: return
        if (loadingMore.value) return
        loadingMore.value = true
        viewModelScope.launch {
            try {
                val result = when (v.tab) {
                    MusicTab.OVERVIEW ->
                        if (repo.observeAlbumsPaging(v.albumQuery).first().hasMore) repo.loadMoreAlbums(v.albumQuery) else null
                    MusicTab.ARTISTS ->
                        if (repo.observeArtistsPaging(v.artistQuery).first().hasMore) repo.loadMoreArtists(v.artistQuery) else null
                    MusicTab.SONGS ->
                        if (repo.observeTracksPaging(v.songQuery).first().hasMore) repo.loadMoreTracks(v.songQuery) else null
                    MusicTab.PLAYLISTS, MusicTab.GENRES -> null
                }
                if (result != null) record(v.key, result)
            } catch (e: CancellationException) {
                throw e
            } finally {
                loadingMore.value = false
            }
        }
    }

    private fun record(key: String, result: RefreshResult) {
        results.update { it + (key to result) }
    }

    private suspend fun load(v: View, force: Boolean) {
        val result = when (v.tab) {
            MusicTab.OVERVIEW -> coroutineScope {
                val home = async { repo.refreshHome(force) }
                val playlists = async { repo.refreshPlaylists(force) }
                val albums = async { repo.refreshAlbums(v.albumQuery, force) }
                home.await()
                worst(playlists.await(), albums.await())
            }
            MusicTab.PLAYLISTS -> repo.refreshPlaylists(force)
            MusicTab.ARTISTS -> repo.refreshArtists(v.artistQuery, force)
            MusicTab.GENRES -> repo.refreshGenres(v.libraryId, force)
            MusicTab.SONGS -> repo.refreshTracks(v.songQuery, force)
        }
        record(v.key, result)
    }

    private fun worst(a: RefreshResult, b: RefreshResult): RefreshResult = when {
        a is RefreshResult.Error -> a
        b is RefreshResult.Error -> b
        a is RefreshResult.Offline -> a
        b is RefreshResult.Offline -> b
        else -> b
    }

    private fun sectionWhat(tab: MusicTab) = when (tab) {
        MusicTab.OVERVIEW -> "albums"
        MusicTab.PLAYLISTS -> "playlists"
        MusicTab.ARTISTS -> "artists"
        MusicTab.GENRES -> "genres"
        MusicTab.SONGS -> "songs"
    }
}
