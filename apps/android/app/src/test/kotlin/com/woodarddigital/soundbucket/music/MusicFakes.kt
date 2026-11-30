package com.woodarddigital.soundbucket.music

import com.woodarddigital.soundbucket.core.data.AlbumListQuery
import com.woodarddigital.soundbucket.core.data.ArtistListQuery
import com.woodarddigital.soundbucket.core.data.LikedList
import com.woodarddigital.soundbucket.core.data.LikedQuery
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.PageInfo
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.data.TrackListQuery
import com.woodarddigital.soundbucket.core.model.AlbumDetail
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ArtistDetail
import com.woodarddigital.soundbucket.core.model.ArtistSummary
import com.woodarddigital.soundbucket.core.model.GenreDetail
import com.woodarddigital.soundbucket.core.model.GenreSummary
import com.woodarddigital.soundbucket.core.model.MusicHomeRow
import com.woodarddigital.soundbucket.core.model.PlaylistDetail
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.TrackSummary
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.map

/** In-memory [MusicRepository]: the tests set the flows, queue refresh outcomes and read the call log. */
class FakeMusicRepository : MusicRepository {
    val calls = mutableListOf<String>()

    /** Outcome of every refresh/loadMore unless [outcomes] has an entry for the call name. */
    var defaultOutcome: RefreshResult = RefreshResult.Ok()
    val outcomes = mutableMapOf<String, RefreshResult>()

    val home = MutableStateFlow<List<MusicHomeRow>?>(null)
    val playlists = MutableStateFlow<List<PlaylistSummary>>(emptyList())
    val albums = MutableStateFlow<List<AlbumSummary>>(emptyList())
    val albumsPage = MutableStateFlow(PageInfo(null, 0))
    val artists = MutableStateFlow<List<ArtistSummary>>(emptyList())
    val artistsPage = MutableStateFlow(PageInfo(null, 0))
    val genres = MutableStateFlow<List<GenreSummary>>(emptyList())
    val tracks = MutableStateFlow<List<TrackSummary>>(emptyList())
    val tracksPage = MutableStateFlow(PageInfo(null, 0))
    val liked = MutableStateFlow(LikedList(emptyList(), null, 0, 0))
    val likedPage = MutableStateFlow(PageInfo(null, 0))
    val likedIds = MutableStateFlow<Set<String>>(emptySet())
    val albumDetails = MutableStateFlow<Map<String, AlbumDetail>>(emptyMap())
    val artistDetails = MutableStateFlow<Map<String, ArtistDetail>>(emptyMap())
    val genreDetails = MutableStateFlow<Map<String, GenreDetail>>(emptyMap())
    val genrePage = MutableStateFlow(PageInfo(null, 0))
    val playlistDetails = MutableStateFlow<Map<String, PlaylistDetail>>(emptyMap())
    val downloadedTracks = MutableStateFlow<List<TrackSummary>>(emptyList())
    val downloadedAlbums = MutableStateFlow<List<AlbumSummary>>(emptyList())

    var lastAlbumQuery: AlbumListQuery? = null
    var lastTrackQuery: TrackListQuery? = null
    var lastLikedQuery: LikedQuery? = null
    var lastGenresLibrary: String? = "unset"
    var lastArtistQuery: ArtistListQuery? = null

    private fun call(name: String): RefreshResult {
        calls += name
        return outcomes[name.substringBefore('(')] ?: defaultOutcome
    }

    fun count(prefix: String) = calls.count { it.startsWith(prefix) }

    override fun observeHome() = home
    override fun observeDownloadedTracks() = downloadedTracks
    override fun observeDownloadedAlbums() = downloadedAlbums
    override suspend fun refreshHome(force: Boolean) = call("refreshHome(force=$force)")

    override fun observePlaylists() = playlists
    override suspend fun refreshPlaylists(force: Boolean) = call("refreshPlaylists(force=$force)")
    override fun observePlaylist(id: String): Flow<PlaylistDetail?> = playlistDetails.map { it[id] }
    override suspend fun refreshPlaylist(id: String, force: Boolean) = call("refreshPlaylist($id,force=$force)")

    override fun observeAlbums(query: AlbumListQuery): Flow<List<AlbumSummary>> {
        lastAlbumQuery = query
        return albums
    }
    override fun observeAlbumsPaging(query: AlbumListQuery) = albumsPage
    override suspend fun refreshAlbums(query: AlbumListQuery, force: Boolean): RefreshResult {
        lastAlbumQuery = query
        return call("refreshAlbums(force=$force,lib=${query.libraryId},sort=${query.sort})")
    }
    override suspend fun loadMoreAlbums(query: AlbumListQuery) = call("loadMoreAlbums()")

    override fun observeAlbum(id: String): Flow<AlbumDetail?> = albumDetails.map { it[id] }
    override suspend fun refreshAlbum(id: String, force: Boolean) = call("refreshAlbum($id,force=$force)")

    override fun observeArtists(query: ArtistListQuery): Flow<List<ArtistSummary>> {
        lastArtistQuery = query
        return artists
    }
    override fun observeArtistsPaging(query: ArtistListQuery) = artistsPage
    override suspend fun refreshArtists(query: ArtistListQuery, force: Boolean): RefreshResult {
        lastArtistQuery = query
        return call("refreshArtists(force=$force,lib=${query.libraryId})")
    }
    override suspend fun loadMoreArtists(query: ArtistListQuery) = call("loadMoreArtists()")

    override fun observeArtist(id: String): Flow<ArtistDetail?> = artistDetails.map { it[id] }
    override suspend fun refreshArtist(id: String, force: Boolean) = call("refreshArtist($id,force=$force)")

    override fun observeGenres(libraryId: String?): Flow<List<GenreSummary>> {
        lastGenresLibrary = libraryId
        return genres
    }
    override suspend fun refreshGenres(libraryId: String?, force: Boolean) = call("refreshGenres(force=$force,lib=$libraryId)")

    override fun observeGenre(id: String): Flow<GenreDetail?> = genreDetails.map { it[id] }
    override fun observeGenrePaging(id: String) = genrePage
    override suspend fun refreshGenre(id: String, force: Boolean) = call("refreshGenre($id,force=$force)")
    override suspend fun loadMoreGenreTracks(id: String) = call("loadMoreGenreTracks($id)")

    override fun observeTracks(query: TrackListQuery): Flow<List<TrackSummary>> {
        lastTrackQuery = query
        return tracks
    }
    override fun observeTracksPaging(query: TrackListQuery) = tracksPage
    override suspend fun refreshTracks(query: TrackListQuery, force: Boolean): RefreshResult {
        lastTrackQuery = query
        return call("refreshTracks(force=$force,lib=${query.libraryId},sort=${query.sort})")
    }
    override suspend fun loadMoreTracks(query: TrackListQuery) = call("loadMoreTracks()")

    override fun observeLiked(query: LikedQuery): Flow<LikedList> {
        lastLikedQuery = query
        return liked
    }
    override fun observeLikedPaging(query: LikedQuery) = likedPage
    override suspend fun refreshLiked(query: LikedQuery, force: Boolean): RefreshResult {
        lastLikedQuery = query
        return call("refreshLiked(force=$force,sort=${query.sort},desc=${query.descending})")
    }
    override suspend fun loadMoreLiked(query: LikedQuery) = call("loadMoreLiked()")
    override fun observeLikedIds() = likedIds
}

class FakeMeRepository(initial: MeSnapshot = MeSnapshot()) : MeRepository {
    val snapshotFlow = MutableStateFlow(initial)
    var refreshCalls = 0
    override val snapshot: Flow<MeSnapshot> = snapshotFlow
    override suspend fun current() = snapshotFlow.value
    override suspend fun refresh(force: Boolean): RefreshResult {
        refreshCalls++
        return RefreshResult.Ok()
    }
    override suspend fun setPodcastsDisabled(disabled: Boolean) = Unit
}
