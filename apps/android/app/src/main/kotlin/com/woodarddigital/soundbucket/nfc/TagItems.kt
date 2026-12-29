package com.woodarddigital.soundbucket.nfc

import com.woodarddigital.soundbucket.core.data.BooksRepository
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.PodcastsRepository
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.data.SermonsRepository
import com.woodarddigital.soundbucket.core.data.TagPlaylist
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
    /**
     * A song is asked for by id and saved with the rows the lists use, so a tag works on a phone that never showed it. An older
     * server has no such route and answers 404: then the saved copy serves, and only without one is the song "not found".
     */
    override suspend fun track(id: String): TagLookup<TrackSummary> = load(
        { music.refreshTrack(id) },
        { music.track(id) },
        notFoundIsFinal = { it.status == 403 },
    )

    override suspend fun album(id: String): TagLookup<TagQueue> = load(
        { music.refreshAlbum(id) },
        { music.observeAlbum(id).first()?.let { TagQueue(QueueContext("album", it.id, it.title), it.tracks) } },
        usable = { it.tracks.isNotEmpty() },
    )

    /**
     * The member's own playlist first, exactly as before. When that is not found, the playlist may be someone else's with tag
     * play switched on: ask for what it plays for this member. A server without that route answers 404 too: not found.
     */
    override suspend fun playlist(id: String): TagLookup<TagQueue> = playlistLookup(
        own = {
            load(
                { music.refreshPlaylist(id) },
                { music.observePlaylist(id).first()?.let { TagQueue(QueueContext("playlist", it.id, it.name), it.tracks) } },
                usable = { it.tracks.isNotEmpty() },
            )
        },
        shared = { music.tagPlaylist(id) },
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
 * The member's own playlist first, exactly as before. When that is not found, the playlist may be someone else's with tag play
 * switched on: ask for what it plays for this member. A server without that route answers 404 too: not found.
 */
internal suspend fun playlistLookup(own: suspend () -> TagLookup<TagQueue>, shared: suspend () -> TagPlaylist): TagLookup<TagQueue> {
    val mine = own()
    if (mine != TagLookup.NotFound) return mine
    return when (val r = shared()) {
        // No history context and no "go to playlist": the playlist is not this account's, and the server only accepts a
        // playlist as a play context for its owner.
        is TagPlaylist.Found -> TagLookup.Found(TagQueue(QueueContext("tracks", null, r.name), r.tracks))
        TagPlaylist.NotFound -> TagLookup.NotFound
        TagPlaylist.Offline -> TagLookup.Offline
        TagPlaylist.Failed -> TagLookup.Failed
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
    /** Which errors say the item is not there whatever is saved. A song's 404 does not: an older server has no such route. */
    notFoundIsFinal: (RefreshResult.Error) -> Boolean = { it.status == 404 || it.status == 403 },
): TagLookup<T> {
    val result = refresh()
    if (result is RefreshResult.Error && notFoundIsFinal(result)) return TagLookup.NotFound
    val data = saved()
    return when {
        // After a good refresh whatever is saved is the truth (an empty album is empty); otherwise it must hold something.
        data != null && (result is RefreshResult.Ok || usable(data)) -> TagLookup.Found(data)
        result is RefreshResult.Ok -> TagLookup.NotFound
        result is RefreshResult.Error && result.status == 404 -> TagLookup.NotFound
        result is RefreshResult.Offline -> TagLookup.Offline
        else -> TagLookup.Failed
    }
}
