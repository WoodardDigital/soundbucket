package com.woodarddigital.soundbucket.core.data

import kotlinx.coroutines.CancellationException
import com.woodarddigital.soundbucket.core.database.dao.AlbumDao
import com.woodarddigital.soundbucket.core.database.dao.DownloadDao
import com.woodarddigital.soundbucket.core.database.dao.AlbumSort
import com.woodarddigital.soundbucket.core.database.dao.ArtistDao
import com.woodarddigital.soundbucket.core.database.dao.GenreDao
import com.woodarddigital.soundbucket.core.database.dao.HomeRowDao
import com.woodarddigital.soundbucket.core.database.dao.LikedSort
import com.woodarddigital.soundbucket.core.database.dao.LikesDao
import com.woodarddigital.soundbucket.core.database.dao.PlaylistDao
import com.woodarddigital.soundbucket.core.database.dao.SyncStateDao
import com.woodarddigital.soundbucket.core.database.dao.TrackDao
import com.woodarddigital.soundbucket.core.database.dao.TrackSort
import com.woodarddigital.soundbucket.core.database.entity.ArtistAlbumEntity
import com.woodarddigital.soundbucket.core.database.entity.HomeRowEntity
import com.woodarddigital.soundbucket.core.model.AlbumDetail
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ArtistDetail
import com.woodarddigital.soundbucket.core.model.ArtistSummary
import com.woodarddigital.soundbucket.core.model.GenreDetail
import com.woodarddigital.soundbucket.core.model.GenreSummary
import com.woodarddigital.soundbucket.core.model.MusicHomeResponse
import com.woodarddigital.soundbucket.core.model.MusicHomeRow
import com.woodarddigital.soundbucket.core.model.PlaylistDetail
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.network.MusicApi
import com.woodarddigital.soundbucket.core.network.ProgressApi
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

data class AlbumListQuery(
    val libraryId: String? = null,
    val query: String? = null,
    val sort: AlbumSort = AlbumSort.ADDED,
    val descending: Boolean = sort.defaultDescending,
    val pageSize: Int = PAGE_SIZE,
)

data class TrackListQuery(
    val libraryId: String? = null,
    val query: String? = null,
    val sort: TrackSort = TrackSort.TITLE,
    val descending: Boolean = sort.defaultDescending,
    val pageSize: Int = PAGE_SIZE,
)

data class ArtistListQuery(val libraryId: String? = null, val pageSize: Int = PAGE_SIZE)

/** Liked Songs. [sort] `LIKED` + descending is newest like first (the server's default). */
data class LikedQuery(
    val sort: LikedSort = LikedSort.LIKED,
    val descending: Boolean = sort.defaultDescending,
    val pageSize: Int = PAGE_SIZE,
)

private const val PAGE_SIZE = 50

/**
 * The cached Liked Songs list. [tracks] are the liked tracks whose rows are cached (pages loaded so far);
 * [total] counts every visible liked track on the server and [unavailableCount] the ones not reachable right now.
 */
data class LikedList(
    val tracks: List<TrackSummary>,
    val total: Int?,
    val unavailableCount: Int,
    val durationMs: Long,
)

interface MusicRepository {
    // --- home rows (`GET /api/music/home`) ---
    fun observeHome(): Flow<List<MusicHomeRow>?>
    suspend fun refreshHome(force: Boolean = false): RefreshResult

    // --- playlists (`GET /api/playlists?system=1`, Liked Songs entry first) ---
    fun observePlaylists(): Flow<List<PlaylistSummary>>
    suspend fun refreshPlaylists(force: Boolean = false): RefreshResult
    fun observePlaylist(id: String): Flow<PlaylistDetail?>

    /** Ids of the playlists that already hold [trackId] (for the add-to-playlist sheet). */
    fun observePlaylistsContaining(trackId: String): Flow<Set<String>> = kotlinx.coroutines.flow.flowOf(emptySet())
    suspend fun refreshPlaylist(id: String, force: Boolean = false): RefreshResult

    // --- albums ---
    fun observeAlbums(query: AlbumListQuery): Flow<List<AlbumSummary>>
    fun observeAlbumsPaging(query: AlbumListQuery): Flow<PageInfo>
    suspend fun refreshAlbums(query: AlbumListQuery, force: Boolean = false): RefreshResult
    suspend fun loadMoreAlbums(query: AlbumListQuery): RefreshResult

    fun observeAlbum(id: String): Flow<AlbumDetail?>
    suspend fun refreshAlbum(id: String, force: Boolean = false): RefreshResult

    // --- artists ---
    fun observeArtists(query: ArtistListQuery = ArtistListQuery()): Flow<List<ArtistSummary>>
    fun observeArtistsPaging(query: ArtistListQuery = ArtistListQuery()): Flow<PageInfo>
    suspend fun refreshArtists(query: ArtistListQuery = ArtistListQuery(), force: Boolean = false): RefreshResult
    suspend fun loadMoreArtists(query: ArtistListQuery = ArtistListQuery()): RefreshResult

    fun observeArtist(id: String): Flow<ArtistDetail?>
    suspend fun refreshArtist(id: String, force: Boolean = false): RefreshResult

    // --- genres ---
    fun observeGenres(libraryId: String? = null): Flow<List<GenreSummary>>
    suspend fun refreshGenres(libraryId: String? = null, force: Boolean = false): RefreshResult

    /** The genre, its albums (first page) and the tracks loaded so far in the server's order; `total` counts all. */
    fun observeGenre(id: String): Flow<GenreDetail?>
    fun observeGenrePaging(id: String): Flow<PageInfo>
    suspend fun refreshGenre(id: String, force: Boolean = false): RefreshResult
    suspend fun loadMoreGenreTracks(id: String): RefreshResult

    // --- songs ---
    fun observeTracks(query: TrackListQuery): Flow<List<TrackSummary>>
    fun observeTracksPaging(query: TrackListQuery): Flow<PageInfo>
    suspend fun refreshTracks(query: TrackListQuery, force: Boolean = false): RefreshResult
    suspend fun loadMoreTracks(query: TrackListQuery): RefreshResult

    /** One song from the saved copy; null when it was never loaded on this phone. */
    suspend fun track(id: String): TrackSummary? = null

    /** Asks the server for one song (`GET /api/tracks/:id`) and saves it with the rows the lists use. An older server answers 404. */
    suspend fun refreshTrack(id: String, force: Boolean = false): RefreshResult = RefreshResult.Ok(false)

    /**
     * A playlist someone else owns, as a tag plays it for this member (`GET /api/playlists/:id/tag-play`). The songs are
     * saved with the rows the lists use; no playlist row is made, since the playlist is not this account's.
     */
    suspend fun tagPlaylist(id: String): TagPlaylist = TagPlaylist.Failed

    /** The owner's current "members can play this from a tag" setting, or null when it cannot be read (offline, an older server). */
    suspend fun tagPlayAllowed(id: String): Boolean? = null

    /** Owner only: switches tag play for a playlist on or off. False when the server could not do it (offline, an older server). */
    suspend fun setTagPlay(id: String, on: Boolean): Boolean = false

    // --- liked songs ---
    fun observeLiked(query: LikedQuery = LikedQuery()): Flow<LikedList>
    fun observeLikedPaging(query: LikedQuery = LikedQuery()): Flow<PageInfo>

    /** Page one of `GET /api/likes`; also refreshes the liked ids so the cached list and the hearts agree. */
    suspend fun refreshLiked(query: LikedQuery = LikedQuery(), force: Boolean = false): RefreshResult
    suspend fun loadMoreLiked(query: LikedQuery = LikedQuery()): RefreshResult

    /** Ids of every liked track (from `GET /api/likes/ids`, refreshed by each sync), for the heart buttons. */
    fun observeLikedIds(): Flow<Set<String>>

    // --- downloads (A3): what is on this phone, for offline mode and the virtual "Downloaded" playlist ---

    /** Cached tracks whose file has been downloaded, by title. */
    fun observeDownloadedTracks(): Flow<List<TrackSummary>> = kotlinx.coroutines.flow.flowOf(emptyList())

    /** Cached albums with at least one downloaded track. */
    fun observeDownloadedAlbums(): Flow<List<AlbumSummary>> = kotlinx.coroutines.flow.flowOf(emptyList())
}

/** What asking for a tag playlist found. */
sealed interface TagPlaylist {
    data class Found(val name: String, val tracks: List<TrackSummary>) : TagPlaylist

    /** 404 or 403: not allowed, unknown, or a server without the route. */
    data object NotFound : TagPlaylist
    data object Offline : TagPlaylist
    data object Failed : TagPlaylist
}

@Serializable
internal data class LikedInfo(val unavailableCount: Int = 0, val durationMs: Long = 0)

@Singleton
class RoomMusicRepository @Inject internal constructor(
    private val api: MusicApi,
    private val progressApi: ProgressApi,
    private val albums: AlbumDao,
    private val artists: ArtistDao,
    private val tracks: TrackDao,
    private val genres: GenreDao,
    private val playlists: PlaylistDao,
    private val likes: LikesDao,
    private val homeRows: HomeRowDao,
    private val syncState: SyncStateDao,
    private val gate: CacheGate,
    private val time: TimeProvider,
    private val downloads: DownloadDao,
    private val pending: PendingWrites,
    private val lock: OutboxLock,
) : MusicRepository {

    // --- home ---

    override fun observeHome(): Flow<List<MusicHomeRow>?> = homeRows.observe(MUSIC_HOME_KEY).map { row ->
        row?.let {
            runCatching { StoreJson.json.decodeFromString(MusicHomeResponse.serializer(), it.json).rows }.getOrNull()
        }
    }.distinctUntilChanged()

    override suspend fun refreshHome(force: Boolean): RefreshResult =
        gate.refresh(MUSIC_HOME_KEY, Ttl.MUSIC_HOME_MS, force) {
            val home = api.home()
            for (row in home.rows) {
                when (row) {
                    is MusicHomeRow.JumpBack -> storeAlbums(row.items)
                    is MusicHomeRow.Added -> storeAlbums(row.items)
                    is MusicHomeRow.TopMonth -> storeTracks(row.items)
                    is MusicHomeRow.Rediscover -> storeTracks(row.items)
                    is MusicHomeRow.Recent -> Unit
                }
            }
            homeRows.upsert(HomeRowEntity(MUSIC_HOME_KEY, encodeMusicHome(home), time.now()))
            null
        }

    // --- playlists ---

    override fun observePlaylists(): Flow<List<PlaylistSummary>> =
        playlists.observeAll().map { rows -> rows.map { it.toSummary() } }

    override suspend fun refreshPlaylists(force: Boolean): RefreshResult {
        // Edits that have not reached the server yet must not be pulled over (a create, a rename, a delete).
        if (pending.hasPlaylistWrites()) return RefreshResult.Ok(refreshed = false)
        return refreshPlaylistsFromServer(force)
    }

    private suspend fun refreshPlaylistsFromServer(force: Boolean): RefreshResult =
        gate.refresh("playlists", Ttl.PLAYLISTS_MS, force) {
            val r = api.playlists(system = 1)
            playlists.replaceSummaries(r.playlists.map { it.toRow() })
            null
        }

    override fun observePlaylistsContaining(trackId: String): Flow<Set<String>> =
        playlists.observePlaylistIdsContaining(trackId).map { it.toSet() }

    /** A `local-` id keeps working after its create was sent: the queries follow the alias to the real id. */
    override fun observePlaylist(id: String): Flow<PlaylistDetail?> =
        combine(playlists.observeResolved(id), playlists.observeTracksResolved(id)) { p, t -> p?.toDetail(t) }

    override suspend fun refreshPlaylist(id: String, force: Boolean): RefreshResult {
        val pid = playlists.resolve(id)
        if (isLocalPlaylistId(pid) || pending.hasWritesFor(pid)) return RefreshResult.Ok(refreshed = false)
        return refreshPlaylistFromServer(pid, force)
    }

    private suspend fun refreshPlaylistFromServer(id: String, force: Boolean): RefreshResult =
        gate.refresh("playlist:$id", Ttl.DETAIL_MS, force) {
            val d = api.playlist(id)
            storeTracks(d.tracks)
            playlists.replaceDetail(d.toEntity(time.now()), d.tracks.map { it.id })
            null
        }

    // --- albums ---

    override fun observeAlbums(query: AlbumListQuery): Flow<List<AlbumSummary>> =
        albums.observeList(query.libraryId, query.query, query.sort, query.descending)
            .map { rows -> rows.map { it.toSummary() } }

    override fun observeAlbumsPaging(query: AlbumListQuery) = gate.observeInfo(albumsKey(query))

    override suspend fun refreshAlbums(query: AlbumListQuery, force: Boolean) =
        gate.refreshFirstPage(albumsKey(query), Ttl.LIST_MS, force, query.pageSize) { o, l -> albumsPage(query, o, l) }

    override suspend fun loadMoreAlbums(query: AlbumListQuery) =
        gate.loadMore(albumsKey(query), Ttl.LIST_MS, query.pageSize) { o, l -> albumsPage(query, o, l) }

    private suspend fun albumsPage(q: AlbumListQuery, offset: Int, limit: Int): PageResult {
        val r = api.albums(
            library = q.libraryId,
            q = q.query?.trim()?.ifEmpty { null },
            sort = q.sort.wire(),
            order = if (q.descending) "desc" else "asc",
            limit = limit,
            offset = offset,
        )
        storeAlbums(r.albums)
        return PageResult(r.albums.size, r.total)
    }

    override fun observeAlbum(id: String): Flow<AlbumDetail?> =
        combine(albums.observeById(id), tracks.observeByAlbum(id)) { a, t -> a?.toDetail(t) }

    override suspend fun refreshAlbum(id: String, force: Boolean): RefreshResult =
        gate.refresh("album:$id", Ttl.DETAIL_MS, force) {
            val d = api.album(id)
            albums.upsertAlbum(d.toEntity(time.now()))
            tracks.replaceAlbumTracks(id, d.tracks.map { it.toEntity() })
            genres.replaceAlbumGenres(id, d.genres.map { it.id })
            null
        }

    // --- artists ---

    override fun observeArtists(query: ArtistListQuery): Flow<List<ArtistSummary>> =
        artists.observeByName(query.libraryId).map { rows -> rows.map { it.toModel() } }

    override fun observeArtistsPaging(query: ArtistListQuery) = gate.observeInfo(artistsKey(query))

    override suspend fun refreshArtists(query: ArtistListQuery, force: Boolean) =
        gate.refreshFirstPage(artistsKey(query), Ttl.LIST_MS, force, query.pageSize) { o, l -> artistsPage(query, o, l) }

    override suspend fun loadMoreArtists(query: ArtistListQuery) =
        gate.loadMore(artistsKey(query), Ttl.LIST_MS, query.pageSize) { o, l -> artistsPage(query, o, l) }

    private suspend fun artistsPage(q: ArtistListQuery, offset: Int, limit: Int): PageResult {
        val r = api.artists(library = q.libraryId, limit = limit, offset = offset)
        artists.upsertAll(r.artists.map { it.toEntity() })
        return PageResult(r.artists.size, r.total)
    }

    override fun observeArtist(id: String): Flow<ArtistDetail?> = combine(
        artists.observeById(id),
        artists.observeAlbums(id, ArtistAlbumEntity.ROLE_ALBUM),
        artists.observeAlbums(id, ArtistAlbumEntity.ROLE_APPEARS_ON),
    ) { a, own, appears ->
        a?.let { ArtistDetail(it.toModel(), own.map { x -> x.toSummary() }, appears.map { x -> x.toSummary() }) }
    }

    override suspend fun refreshArtist(id: String, force: Boolean): RefreshResult =
        gate.refresh("artist:$id", Ttl.DETAIL_MS, force) {
            val d = api.artist(id)
            artists.upsertAll(listOf(d.artist.toEntity()))
            storeAlbums(d.albums + d.appearsOn)
            artists.replaceAlbumLinks(id, d.albums.map { it.id }, d.appearsOn.map { it.id })
            null
        }

    // --- genres ---

    override fun observeGenres(libraryId: String?): Flow<List<GenreSummary>> =
        genres.observeByLibrary(libraryId).map { rows -> rows.map { it.toModel() } }

    override suspend fun refreshGenres(libraryId: String?, force: Boolean): RefreshResult =
        gate.refresh("genres:${libraryId ?: "all"}", Ttl.GENRES_MS, force) {
            genres.upsertAll(api.genres(libraryId).genres.map { it.toEntity() })
            null
        }

    override fun observeGenre(id: String): Flow<GenreDetail?> = combine(
        genres.observeById(id),
        albums.observeByGenre(id),
        tracks.observeByGenre(id),
        gate.observeInfo(genreKey(id)),
    ) { g, a, t, info ->
        g?.let { GenreDetail(it.toModel(), a.map { x -> x.toSummary() }, t.map { x -> x.toModel() }, info.total ?: t.size) }
    }

    override fun observeGenrePaging(id: String) = gate.observeInfo(genreKey(id))

    override suspend fun refreshGenre(id: String, force: Boolean) =
        gate.refreshFirstPage(genreKey(id), Ttl.DETAIL_MS, force, PAGE_SIZE) { o, l -> genrePage(id, o, l) }

    override suspend fun loadMoreGenreTracks(id: String) =
        gate.loadMore(genreKey(id), Ttl.DETAIL_MS, PAGE_SIZE) { o, l -> genrePage(id, o, l) }

    private suspend fun genrePage(id: String, offset: Int, limit: Int): PageResult {
        val d = api.genre(id, limit = limit, offset = offset)
        storeTracks(d.tracks)
        if (offset == 0) storeAlbums(d.albums)
        // Page one replaces the album links; later pages only add track links after the slice already stored.
        genres.replaceGenreDetail(
            genre = d.genre.toEntity(),
            albumIds = if (offset == 0) d.albums.map { it.id } else albums.observeByGenre(id).first().map { it.id },
            trackIds = d.tracks.map { it.id },
            firstPosition = offset,
        )
        return PageResult(d.tracks.size, d.total)
    }

    // --- songs ---

    override fun observeTracks(query: TrackListQuery): Flow<List<TrackSummary>> =
        tracks.observeList(query.libraryId, query.query, query.sort, query.descending)
            .map { rows -> rows.map { it.toModel() } }

    override suspend fun track(id: String): TrackSummary? = tracks.getById(id)?.toModel()

    override suspend fun tagPlaylist(id: String): TagPlaylist = try {
        val r = api.playlistTagPlay(id)
        storeTracks(r.tracks)
        TagPlaylist.Found(r.name, r.tracks)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        when (val r = e.toRefreshResult()) {
            RefreshResult.Offline -> TagPlaylist.Offline
            is RefreshResult.Error -> if (r.status == 404 || r.status == 403) TagPlaylist.NotFound else TagPlaylist.Failed
            else -> TagPlaylist.Failed
        }
    }

    override suspend fun tagPlayAllowed(id: String): Boolean? = try {
        api.playlist(id).tagPlay
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        null
    }

    override suspend fun setTagPlay(id: String, on: Boolean): Boolean = try {
        if (on) api.allowTagPlay(id) else api.denyTagPlay(id)
        true
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        false
    }

    override suspend fun refreshTrack(id: String, force: Boolean): RefreshResult =
        gate.refresh("track:$id", Ttl.DETAIL_MS, force) {
            storeTracks(listOf(api.track(id)))
            null
        }

    override fun observeTracksPaging(query: TrackListQuery) = gate.observeInfo(tracksKey(query))

    override suspend fun refreshTracks(query: TrackListQuery, force: Boolean) =
        gate.refreshFirstPage(tracksKey(query), Ttl.LIST_MS, force, query.pageSize) { o, l -> tracksPage(query, o, l) }

    override suspend fun loadMoreTracks(query: TrackListQuery) =
        gate.loadMore(tracksKey(query), Ttl.LIST_MS, query.pageSize) { o, l -> tracksPage(query, o, l) }

    private suspend fun tracksPage(q: TrackListQuery, offset: Int, limit: Int): PageResult {
        val r = api.tracks(
            library = q.libraryId,
            q = q.query?.trim()?.ifEmpty { null },
            sort = q.sort.wire(),
            order = if (q.descending) "desc" else "asc",
            limit = limit,
            offset = offset,
        )
        storeTracks(r.tracks)
        return PageResult(r.tracks.size, r.total)
    }

    // --- liked ---

    override fun observeLiked(query: LikedQuery): Flow<LikedList> = combine(
        likes.observeTracks(query.sort, query.descending),
        gate.observeInfo(likedKey(query)),
        syncState.observe(LIKED_INFO_KEY),
    ) { rows, info, infoJson ->
        val extra = infoJson?.let { runCatching { StoreJson.json.decodeFromString(LikedInfo.serializer(), it) }.getOrNull() }
        LikedList(rows.map { it.toModel() }, info.total, extra?.unavailableCount ?: 0, extra?.durationMs ?: 0)
    }

    override fun observeLikedPaging(query: LikedQuery) = gate.observeInfo(likedKey(query))

    override suspend fun refreshLiked(query: LikedQuery, force: Boolean) =
        gate.refreshFirstPage(likedKey(query), Ttl.LIST_MS, force, query.pageSize) { o, l ->
            // The ids first: the cached list is "liked ids joined to cached tracks".
            replaceLikedIds(lock, likes, pending, { progressApi.likeIds() }) { it.ids }
            likedPage(query, o, l)
        }

    override suspend fun loadMoreLiked(query: LikedQuery) =
        gate.loadMore(likedKey(query), Ttl.LIST_MS, query.pageSize) { o, l -> likedPage(query, o, l) }

    private suspend fun likedPage(q: LikedQuery, offset: Int, limit: Int): PageResult {
        val r = api.likes(sort = q.sort.wire(), order = if (q.descending) "desc" else "asc", limit = limit, offset = offset)
        storeTracks(r.tracks)
        syncState.set(
            LIKED_INFO_KEY,
            StoreJson.json.encodeToString(LikedInfo.serializer(), LikedInfo(r.unavailableCount, r.durationMs)),
        )
        return PageResult(r.tracks.size, r.total)
    }

    override fun observeLikedIds(): Flow<Set<String>> = likes.observeIds().map { it.toSet() }

    override fun observeDownloadedTracks(): Flow<List<TrackSummary>> =
        downloads.observeDownloadedTracks().map { rows -> rows.map { it.toModel() } }

    override fun observeDownloadedAlbums(): Flow<List<AlbumSummary>> =
        downloads.observeDownloadedAlbums().map { rows -> rows.map { it.toSummary() } }

    // --- shared writes ---

    private suspend fun storeAlbums(list: List<AlbumSummary>) {
        if (list.isNotEmpty()) albums.upsertSummaries(list.map { it.toRow() })
    }

    private suspend fun storeTracks(list: List<TrackSummary>) {
        if (list.isNotEmpty()) tracks.upsertAll(list.map { it.toEntity() })
    }

    private fun encodeMusicHome(home: MusicHomeResponse): String {
        val json = StoreJson.json
        fun row(r: MusicHomeRow): JsonElement = when (r) {
            is MusicHomeRow.Recent -> json.encodeToJsonElement(MusicHomeRow.Recent.serializer(), r)
            is MusicHomeRow.JumpBack -> json.encodeToJsonElement(MusicHomeRow.JumpBack.serializer(), r)
            is MusicHomeRow.TopMonth -> json.encodeToJsonElement(MusicHomeRow.TopMonth.serializer(), r)
            is MusicHomeRow.Added -> json.encodeToJsonElement(MusicHomeRow.Added.serializer(), r)
            is MusicHomeRow.Rediscover -> json.encodeToJsonElement(MusicHomeRow.Rediscover.serializer(), r)
        }
        return json.encodeToString(JsonObject.serializer(), buildJsonObject { put("rows", JsonArray(home.rows.map(::row))) })
    }

    private fun albumsKey(q: AlbumListQuery) =
        "albums:${q.libraryId ?: "all"}:${q.sort.wire()}:${if (q.descending) "desc" else "asc"}:${q.query?.trim()?.lowercase().orEmpty()}"

    private fun tracksKey(q: TrackListQuery) =
        "tracks:${q.libraryId ?: "all"}:${q.sort.wire()}:${if (q.descending) "desc" else "asc"}:${q.query?.trim()?.lowercase().orEmpty()}"

    private fun artistsKey(q: ArtistListQuery) = "artists:${q.libraryId ?: "all"}"
    private fun genreKey(id: String) = "genre:$id"
    private fun likedKey(q: LikedQuery) = "likes:${q.sort.wire()}:${if (q.descending) "desc" else "asc"}"

    companion object {
        const val MUSIC_HOME_KEY = "music:home"
        internal const val LIKED_INFO_KEY = "likesInfo"
    }
}

private fun AlbumSort.wire() = when (this) {
    AlbumSort.ADDED -> "added"
    AlbumSort.TITLE -> "title"
    AlbumSort.ARTIST -> "artist"
    AlbumSort.YEAR -> "year"
}

private fun TrackSort.wire() = when (this) {
    TrackSort.TITLE -> "title"
    TrackSort.ARTIST -> "artist"
    TrackSort.ALBUM -> "album"
    TrackSort.ADDED -> "added"
}

private fun LikedSort.wire() = when (this) {
    LikedSort.LIKED -> "liked"
    LikedSort.TITLE -> "title"
    LikedSort.ARTIST -> "artist"
    LikedSort.ALBUM -> "album"
}
