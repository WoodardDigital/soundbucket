package com.woodarddigital.soundbucket.core.player.auto

import com.woodarddigital.soundbucket.core.data.AlbumListQuery
import com.woodarddigital.soundbucket.core.data.BookListQuery
import com.woodarddigital.soundbucket.core.data.BooksRepository
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.PodcastsRepository
import com.woodarddigital.soundbucket.core.data.TrackListQuery
import com.woodarddigital.soundbucket.core.database.dao.BookStatus
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ContinueListeningEntry
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.PodcastSummary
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

    suspend fun newEpisodes(): List<EpisodeSummary>
    suspend fun shows(): List<PodcastSummary>
    suspend fun show(id: String): PodcastSummary?
    suspend fun episodes(showId: String): List<EpisodeSummary>
    suspend fun downloadedEpisodes(): List<EpisodeSummary>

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

    override suspend fun newEpisodes(): List<EpisodeSummary> =
        podcasts.observeLatestEpisodes().first().ifEmpty { books.observeHome().first()?.newEpisodes.orEmpty() }

    override suspend fun shows(): List<PodcastSummary> = podcasts.observePodcasts().first().followed

    override suspend fun show(id: String): PodcastSummary? = podcasts.observePodcasts().first().let { l -> (l.followed + l.others).firstOrNull { it.id == id } }

    override suspend fun episodes(showId: String): List<EpisodeSummary> = podcasts.observeEpisodes(showId).first()

    override suspend fun downloadedEpisodes(): List<EpisodeSummary> = podcasts.observeDownloadedEpisodes().first()

    override suspend fun searchBooks(term: String): List<ItemSummary> = books.observeList(BookListQuery(query = term)).first()

    override suspend fun searchAlbums(term: String): List<AlbumSummary> = music.observeAlbums(AlbumListQuery(query = term)).first()

    override suspend fun searchTracks(term: String): List<TrackSummary> = music.observeTracks(TrackListQuery(query = term)).first()

    override suspend fun searchShows(term: String): List<PodcastSummary> =
        podcasts.observePodcasts().first().let { l -> (l.followed + l.others).filter { it.title.contains(term, ignoreCase = true) } }
}
