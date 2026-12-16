package com.woodarddigital.soundbucket.core.download

import com.woodarddigital.soundbucket.core.data.BooksRepository
import com.woodarddigital.soundbucket.core.data.SermonsRepository
import com.woodarddigital.soundbucket.core.data.refreshBookOrSermon
import com.woodarddigital.soundbucket.core.data.LikedQuery
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.PodcastsRepository
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.database.dao.AlbumDao
import com.woodarddigital.soundbucket.core.database.dao.BookDao
import com.woodarddigital.soundbucket.core.database.dao.LikesDao
import com.woodarddigital.soundbucket.core.database.dao.PlaylistDao
import com.woodarddigital.soundbucket.core.database.dao.PodcastDao
import com.woodarddigital.soundbucket.core.database.dao.TrackDao
import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.core.database.entity.TrackEntity
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.first

/**
 * Plans from what Room has cached, after asking the server for a fresh copy when it can (a failed refresh is fine: the
 * cached copy is used). Playlists and Liked songs are frozen here: the plan lists the tracks as they are right now.
 */
@Singleton
class RoomDownloadSources @Inject constructor(
    private val refresher: SourceRefresher,
    private val bookDao: BookDao,
    private val albumDao: AlbumDao,
    private val trackDao: TrackDao,
    private val playlistDao: PlaylistDao,
    private val likesDao: LikesDao,
    private val podcastDao: PodcastDao,
) : DownloadSources {

    override suspend fun plan(kind: String, targetId: String): PlanResult = when (kind) {
        DownloadKind.BOOK -> book(targetId)
        DownloadKind.ALBUM -> album(targetId)
        DownloadKind.PLAYLIST -> playlist(targetId)
        DownloadKind.LIKED -> liked()
        DownloadKind.EPISODE -> episode(targetId)
        else -> PlanResult.Unavailable
    }

    private suspend fun book(id: String): PlanResult {
        if (refresher.book(id).isNotFound()) return PlanResult.Gone
        val book = bookDao.getById(id) ?: return PlanResult.Unavailable
        val files = bookDao.getFiles(id)
        if (book.detailFetchedAt == null || files.isEmpty()) return PlanResult.Unavailable
        if (book.canDownload != true) return PlanResult.Forbidden
        val authors = book.authorsText.takeIf { it.isNotBlank() }
        return PlanResult.Ok(
            DownloadPlan(
                kind = DownloadKind.BOOK, targetId = id, title = book.title, subtitle = authors, coverHash = book.coverHash,
                files = files.map {
                    PlannedFile(
                        "book", id, it.id, it.downloadPath.ifBlank { "/api/items/$id/files/${it.id}/download" }, it.size, it.mime,
                    )
                },
                signature = signatureOf(files.map { it.id }),
            ),
        )
    }

    private suspend fun album(id: String): PlanResult {
        if (refresher.album(id).isNotFound()) return PlanResult.Gone
        val album = albumDao.getById(id) ?: return PlanResult.Unavailable
        val tracks = trackDao.getByAlbum(id)
        if (tracks.isEmpty()) return PlanResult.Unavailable
        if (album.canDownload != true) return PlanResult.Forbidden
        val usable = tracks.filter { it.canDownload }
        if (usable.isEmpty()) return PlanResult.Forbidden
        return PlanResult.Ok(
            DownloadPlan(
                kind = DownloadKind.ALBUM, targetId = id, title = album.title, subtitle = album.albumArtistName,
                coverHash = album.coverHash, files = usable.map(::trackFile), skipped = tracks.size - usable.size,
                signature = signatureOf(tracks.map { it.id }),
            ),
        )
    }

    private suspend fun playlist(id: String): PlanResult {
        if (refresher.playlist(id).isNotFound()) return PlanResult.Gone
        val playlist = playlistDao.getById(id) ?: return PlanResult.Unavailable
        val ids = playlistDao.getTrackIds(id).distinct()
        val byId = cachedTracks(ids)
        val usable = ids.mapNotNull { byId[it] }.filter { it.canDownload }
        if (ids.isNotEmpty() && usable.isEmpty()) return PlanResult.Forbidden
        return PlanResult.Ok(
            DownloadPlan(
                kind = DownloadKind.PLAYLIST, targetId = id, title = playlist.name, subtitle = "${usable.size} songs",
                coverHash = playlist.coverHash, files = usable.map(::trackFile), skipped = ids.size - usable.size,
                // A smart playlist's own content hash; any other playlist is told apart by its ids.
                signature = signatureOf(ids, playlist.contentHash),
            ),
        )
    }

    private suspend fun liked(): PlanResult {
        refresher.liked()
        val tracks = likesDao.observeTracks().first().take(LIKED_MAX)
        if (tracks.isEmpty()) return PlanResult.Unavailable
        val usable = tracks.filter { it.canDownload }
        if (usable.isEmpty()) return PlanResult.Forbidden
        return PlanResult.Ok(
            DownloadPlan(
                kind = DownloadKind.LIKED, targetId = DownloadKind.LIKED, title = "Liked Songs", subtitle = "${usable.size} songs",
                coverHash = null, files = usable.map(::trackFile), skipped = tracks.size - usable.size,
                signature = signatureOf(tracks.map { it.id }),
            ),
        )
    }

    private suspend fun episode(id: String): PlanResult {
        if (refresher.episode(id).isNotFound()) return PlanResult.Gone
        val ep = podcastDao.getEpisode(id) ?: return PlanResult.Unavailable
        if (!ep.canDownload) return PlanResult.Forbidden
        val keepVideo = podcastDao.getById(ep.podcastId)?.keepVideo == true
        val extractAudio = ep.mediaKind == "video" && !keepVideo
        val path = "/api/episodes/$id/fetch?dl=1" + if (extractAudio) "&audio=1" else ""
        return PlanResult.Ok(
            DownloadPlan(
                kind = DownloadKind.EPISODE, targetId = id, title = ep.title, subtitle = ep.podcastTitle, coverHash = ep.coverHash,
                files = listOf(PlannedFile("episode", id, null, path, ep.enclosureSize ?: 0, null, needsAudioPrep = extractAudio)),
                signature = signatureOf(listOf(id)), podcastId = ep.podcastId,
            ),
        )
    }

    private fun RefreshResult.isNotFound() = this is RefreshResult.Error && (status == 404 || code == "not_found")

    private suspend fun cachedTracks(ids: List<String>): Map<String, TrackEntity> =
        ids.chunked(500).flatMap { trackDao.getByIds(it) }.associateBy { it.id }

    private fun trackFile(t: TrackEntity) =
        PlannedFile("track", t.id, null, "/api/tracks/${t.id}/download", t.size, t.mime)

    private companion object {
        const val LIKED_MAX = 1000
    }
}

/** Asks the server for a fresh copy of what is about to be downloaded (the answers only matter for a 404). */
interface SourceRefresher {
    suspend fun book(id: String): RefreshResult
    suspend fun album(id: String): RefreshResult
    suspend fun playlist(id: String): RefreshResult

    /** Pages through Liked songs, up to 1000 tracks (the web's `LIKED_SNAPSHOT_MAX`). */
    suspend fun liked(): RefreshResult
    suspend fun episode(id: String): RefreshResult
}

@Singleton
class RepositorySourceRefresher @Inject constructor(
    private val books: BooksRepository,
    private val sermons: SermonsRepository,
    private val music: MusicRepository,
    private val podcasts: PodcastsRepository,
) : SourceRefresher {
    /** A sermon downloads through the book machinery; its detail comes from the sermon route (see [refreshBookOrSermon]). */
    override suspend fun book(id: String) = refreshBookOrSermon(books, sermons, id, force = true)
    override suspend fun album(id: String) = music.refreshAlbum(id, force = true)
    override suspend fun playlist(id: String) = music.refreshPlaylist(id, force = true)
    override suspend fun episode(id: String) = podcasts.refreshEpisode(id, force = true)

    override suspend fun liked(): RefreshResult {
        val query = LikedQuery(pageSize = 200)
        val first = music.refreshLiked(query, force = true)
        if (first !is RefreshResult.Ok) return first
        while (music.observeLiked(query).first().tracks.size < 1000) {
            if (!music.observeLikedPaging(query).first().hasMore) break
            if (music.loadMoreLiked(query) !is RefreshResult.Ok) break
        }
        return first
    }
}
