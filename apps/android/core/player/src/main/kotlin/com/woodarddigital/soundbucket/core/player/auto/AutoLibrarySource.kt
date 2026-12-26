package com.woodarddigital.soundbucket.core.player.auto

import com.woodarddigital.soundbucket.core.data.AlbumListQuery
import com.woodarddigital.soundbucket.core.data.BookListQuery
import com.woodarddigital.soundbucket.core.data.BooksRepository
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.PodcastsRepository
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.data.SermonListQuery
import com.woodarddigital.soundbucket.core.data.SermonsRepository
import com.woodarddigital.soundbucket.core.data.TrackListQuery
import com.woodarddigital.soundbucket.core.database.dao.AlbumSort
import com.woodarddigital.soundbucket.core.database.dao.BookStatus
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ArtistSummary
import com.woodarddigital.soundbucket.core.model.ContinueListeningEntry
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.PodcastSummary
import com.woodarddigital.soundbucket.core.model.SermonSummary
import com.woodarddigital.soundbucket.core.model.TrackSummary
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.first

/**
 * What the Android Auto browse tree reads. Every call answers from Room and never from the network, so a node works with no
 * connection (and with the app closed). A call returns what is cached, which may be less than the server has.
 */
interface AutoLibrarySource {
    suspend fun continueListening(): List<ContinueListeningEntry>
    suspend fun recentBooks(): List<ItemSummary>
    suspend fun allBooks(): List<ItemSummary>
    suspend fun downloadedBooks(): List<ItemSummary>

    suspend fun likedTracks(): List<TrackSummary>
    suspend fun playlists(): List<PlaylistSummary>
    suspend fun playlist(id: String): Pair<PlaylistSummary, List<TrackSummary>>?
    suspend fun recentAlbums(): List<AlbumSummary>
    suspend fun album(id: String): Pair<AlbumSummary, List<TrackSummary>>?
    suspend fun downloadedAlbums(): List<AlbumSummary>
    suspend fun downloadedTracks(): List<TrackSummary>

    /** Every cached album, A to Z. */
    suspend fun allAlbums(): List<AlbumSummary>
    suspend fun artists(): List<ArtistSummary>

    /** The cached tracks of the genre called [name] (case ignored), for a "play some jazz" request. */
    suspend fun genreTracks(name: String): List<TrackSummary>

    /** An artist and the albums cached for them (their own, else any cached album by them). Null when the artist is not cached. */
    suspend fun artist(id: String): Pair<ArtistSummary, List<AlbumSummary>>?

    suspend fun newEpisodes(): List<EpisodeSummary>
    suspend fun shows(): List<PodcastSummary>
    suspend fun show(id: String): PodcastSummary?
    suspend fun episodes(showId: String): List<EpisodeSummary>
    suspend fun downloadedEpisodes(): List<EpisodeSummary>

    /** Any cached episode, not only the new or downloaded ones. */
    suspend fun episode(id: String): EpisodeSummary?

    /** Cached sermons, newest preached first. Empty for a user with no sermons library. */
    suspend fun sermons(): List<SermonSummary>
    suspend fun sermon(id: String): SermonSummary?

    /**
     * Asks the repositories to refresh the lists the tree reads. Each one is gated by its own cache lifetime, so this is cheap when
     * nothing is stale. True when any list was refetched (the tree may have changed).
     */
    suspend fun refreshStale(): Boolean

    suspend fun searchBooks(term: String): List<ItemSummary>
    suspend fun searchAlbums(term: String): List<AlbumSummary>
    suspend fun searchTracks(term: String): List<TrackSummary>
    suspend fun searchShows(term: String): List<PodcastSummary>
}

@Singleton
class RoomAutoLibrarySource @Inject constructor(
    private val books: BooksRepository,
    private val music: MusicRepository,
    private val podcasts: PodcastsRepository,
    private val sermonsRepo: SermonsRepository,
) : AutoLibrarySource {
    override suspend fun continueListening(): List<ContinueListeningEntry> = books.observeHome().first()?.continueListening.orEmpty()

    override suspend fun recentBooks(): List<ItemSummary> = books.observeList(BookListQuery()).first()

    override suspend fun allBooks(): List<ItemSummary> = books.observeList(BookListQuery(pageSize = BookListQuery.SERIES_PAGE_SIZE)).first()

    override suspend fun downloadedBooks(): List<ItemSummary> = books.observeList(BookListQuery(status = BookStatus.DOWNLOADED)).first()

    override suspend fun likedTracks(): List<TrackSummary> = music.observeLiked().first().tracks

    override suspend fun playlists(): List<PlaylistSummary> = music.observePlaylists().first()

    override suspend fun playlist(id: String): Pair<PlaylistSummary, List<TrackSummary>>? =
        music.observePlaylist(id).first()?.let { it.toSummary() to it.tracks }

    override suspend fun recentAlbums(): List<AlbumSummary> = music.observeAlbums(AlbumListQuery()).first()

    override suspend fun album(id: String): Pair<AlbumSummary, List<TrackSummary>>? =
        music.observeAlbum(id).first()?.let { it.toSummary() to it.tracks }

    override suspend fun downloadedAlbums(): List<AlbumSummary> = music.observeDownloadedAlbums().first()

    override suspend fun downloadedTracks(): List<TrackSummary> = music.observeDownloadedTracks().first()

    override suspend fun allAlbums(): List<AlbumSummary> = music.observeAlbums(AlbumListQuery(sort = AlbumSort.TITLE, descending = false)).first()

    override suspend fun artists(): List<ArtistSummary> = music.observeArtists().first()

    override suspend fun genreTracks(name: String): List<TrackSummary> {
        val genre = music.observeGenres().first().firstOrNull { it.name.equals(name, ignoreCase = true) } ?: return emptyList()
        return music.observeGenre(genre.id).first()?.tracks.orEmpty()
    }

    override suspend fun artist(id: String): Pair<ArtistSummary, List<AlbumSummary>>? {
        val detail = music.observeArtist(id).first() ?: return null
        val albums = detail.albums.ifEmpty { allAlbums().filter { it.albumArtist.id == id } }
        return detail.artist to albums
    }

    override suspend fun newEpisodes(): List<EpisodeSummary> =
        podcasts.observeLatestEpisodes().first().ifEmpty { books.observeHome().first()?.newEpisodes.orEmpty() }

    override suspend fun shows(): List<PodcastSummary> = podcasts.observePodcasts().first().followed

    override suspend fun show(id: String): PodcastSummary? = podcasts.observePodcasts().first().let { l -> (l.followed + l.others).firstOrNull { it.id == id } }

    override suspend fun episodes(showId: String): List<EpisodeSummary> = podcasts.observeEpisodes(showId).first()

    override suspend fun downloadedEpisodes(): List<EpisodeSummary> = podcasts.observeDownloadedEpisodes().first()

    override suspend fun episode(id: String): EpisodeSummary? = podcasts.observeEpisode(id).first()?.toSummary()

    override suspend fun sermons(): List<SermonSummary> = sermonsRepo.observeList(SermonListQuery()).first()

    override suspend fun sermon(id: String): SermonSummary? = sermons().firstOrNull { it.id == id }
        ?: sermonsRepo.observeDetail(id).first()?.sermon?.let {
            SermonSummary(
                id = it.id, libraryId = it.libraryId, title = it.title, preacher = it.preacher, series = it.series, preachedOn = it.preachedOn,
                durationMs = it.durationMs, coverUrl = it.coverUrl, progress = it.progress, addedAt = it.addedAt, coverHash = it.coverHash,
            )
        }

    override suspend fun refreshStale(): Boolean {
        val results = listOf<suspend () -> RefreshResult>(
            { books.refreshHome() },
            { books.refreshList(BookListQuery()) },
            { music.refreshLiked() },
            { music.refreshPlaylists() },
            { music.refreshAlbums(AlbumListQuery()) },
            { podcasts.refreshPodcasts() },
            { podcasts.refreshLatest() },
            { sermonsRepo.refreshList(SermonListQuery()) },
        ).map { call -> try { call() } catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (_: Exception) { RefreshResult.Ok(refreshed = false) } }
        return results.any { it is RefreshResult.Ok && it.refreshed }
    }

    override suspend fun searchBooks(term: String): List<ItemSummary> = books.observeList(BookListQuery(query = term)).first()

    override suspend fun searchAlbums(term: String): List<AlbumSummary> = music.observeAlbums(AlbumListQuery(query = term)).first()

    override suspend fun searchTracks(term: String): List<TrackSummary> = music.observeTracks(TrackListQuery(query = term)).first()

    override suspend fun searchShows(term: String): List<PodcastSummary> =
        podcasts.observePodcasts().first().let { l -> (l.followed + l.others).filter { it.title.contains(term, ignoreCase = true) } }
}
