package com.woodarddigital.soundbucket.nfc

import com.woodarddigital.soundbucket.core.data.BooksRepository
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.PodcastsRepository
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.data.SermonsRepository
import com.woodarddigital.soundbucket.core.data.refreshBookOrSermon
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.player.QueueContext
import javax.inject.Inject
import kotlinx.coroutines.flow.first

/** The songs a tag plays, and the queue they belong to. */
data class TagQueue(val context: QueueContext, val tracks: List<TrackSummary>)

/** What looking up a tag's item found. */
sealed interface TagLookup<out T> {
    data class Found<T>(val value: T) : TagLookup<T>

    /** The server has no such item, or the account may not see it. */
    data object NotFound : TagLookup<Nothing>

    /** The server could not be reached and nothing is saved on the phone. */
    data object Offline : TagLookup<Nothing>

    data object Failed : TagLookup<Nothing>
}

/** Finds what a tag points at, through the app's repositories (their saved copies serve when the server is out of reach). */
interface TagItems {
    suspend fun track(id: String): TagLookup<TrackSummary>
    suspend fun album(id: String): TagLookup<TagQueue>
    suspend fun playlist(id: String): TagLookup<TagQueue>
    suspend fun liked(): TagLookup<TagQueue>
    suspend fun book(id: String): TagLookup<Unit>
    suspend fun sermon(id: String): TagLookup<Unit>
    suspend fun episode(id: String): TagLookup<Unit>
}

class RoomTagItems @Inject constructor(
    private val music: MusicRepository,
    private val books: BooksRepository,
    private val sermons: SermonsRepository,
    private val podcasts: PodcastsRepository,
) : TagItems {
    /** A song comes from the saved copy: the server has no route for one song's details. */
    override suspend fun track(id: String): TagLookup<TrackSummary> =
        music.track(id)?.let { TagLookup.Found(it) } ?: TagLookup.NotFound

    override suspend fun album(id: String): TagLookup<TagQueue> = load(
        { music.refreshAlbum(id) },
        { music.observeAlbum(id).first()?.let { TagQueue(QueueContext("album", it.id, it.title), it.tracks) } },
        usable = { it.tracks.isNotEmpty() },
    )

    override suspend fun playlist(id: String): TagLookup<TagQueue> = load(
        { music.refreshPlaylist(id) },
        { music.observePlaylist(id).first()?.let { TagQueue(QueueContext("playlist", it.id, it.name), it.tracks) } },
        usable = { it.tracks.isNotEmpty() },
    )

    override suspend fun liked(): TagLookup<TagQueue> = load(
        {
            val r = music.refreshLiked()
            // Liked Songs come in pages: take more until there are plenty to queue.
            var pages = 0
            while (r.isSuccess && pages++ < MAX_LIKED_PAGES && music.observeLikedPaging().first().hasMore) {
                if (!music.loadMoreLiked().isSuccess) break
            }
            r
        },
        { TagQueue(QueueContext("liked", "liked", "Liked Songs"), music.observeLiked().first().tracks) },
        usable = { it.tracks.isNotEmpty() },
    )

    override suspend fun book(id: String): TagLookup<Unit> = load(
        { refreshBookOrSermon(books, sermons, id, force = false) },
        { if (sermons.isSermon(id) || books.observeDetail(id).first() != null) Unit else null },
    )

    override suspend fun sermon(id: String): TagLookup<Unit> = load(
        { sermons.refreshDetail(id) },
        { if (sermons.isSermon(id)) Unit else null },
    )

    override suspend fun episode(id: String): TagLookup<Unit> = load(
        { podcasts.refreshEpisode(id) },
        { podcasts.observeEpisode(id).first()?.let { Unit } },
    )

    private companion object {
        const val MAX_LIKED_PAGES = 20
    }
}

/**
 * Refreshes, then reads what is saved. A saved copy with something in it serves when the server is out of reach; a 403 or 404 means the item is not
 * there for this account whatever is saved. Nothing found after a good refresh is [TagLookup.NotFound].
 */
internal suspend fun <T : Any> load(
    refresh: suspend () -> RefreshResult,
    saved: suspend () -> T?,
    usable: (T) -> Boolean = { true },
): TagLookup<T> {
    val result = refresh()
    if (result is RefreshResult.Error && (result.status == 404 || result.status == 403)) return TagLookup.NotFound
    val data = saved()
    return when {
        // After a good refresh whatever is saved is the truth (an empty album is empty); otherwise it must hold something.
        data != null && (result is RefreshResult.Ok || usable(data)) -> TagLookup.Found(data)
        result is RefreshResult.Ok -> TagLookup.NotFound
        result is RefreshResult.Offline -> TagLookup.Offline
        else -> TagLookup.Failed
    }
}
