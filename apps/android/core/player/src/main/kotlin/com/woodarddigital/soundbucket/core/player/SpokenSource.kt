package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.data.BooksRepository
import com.woodarddigital.soundbucket.core.data.PodcastsRepository
import com.woodarddigital.soundbucket.core.data.refreshBookOrSermon
import com.woodarddigital.soundbucket.core.data.SermonsRepository
import com.woodarddigital.soundbucket.core.model.EpisodeDetail
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.SermonSummary
import com.woodarddigital.soundbucket.core.model.ItemDetail
import com.woodarddigital.soundbucket.core.model.ItemProgress
import javax.inject.Inject
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first

/** What the engine needs to start a book or an episode. A null means it is not known and cannot be fetched. */
interface SpokenSource {
    suspend fun book(id: String): ItemDetail?
    suspend fun episode(id: String): EpisodeDetail?

    /** The saved position, kept in step with the outbox (Room is written before the outbox). */
    suspend fun progress(targetType: String, id: String): ItemProgress?
    fun observeProgress(targetType: String, id: String): Flow<ItemProgress?>

    /** The newest item to continue, from the cached home screen: `book` or `episode` and its id. */
    suspend fun lastListening(): Pair<String, String>?
}

/** Repository-backed: refresh when the cached copy is old (TTL) or missing, otherwise read Room, so it works offline. */
class RepositorySpokenSource @Inject constructor(
    private val books: BooksRepository,
    private val podcasts: PodcastsRepository,
    private val sermons: SermonsRepository,
) : SpokenSource {
    override suspend fun book(id: String): ItemDetail? {
        refreshBookOrSermon(books, sermons, id, force = false)
        return books.observeDetail(id).first()?.takeIf { it.hasDetail }?.item
    }

    override suspend fun episode(id: String): EpisodeDetail? {
        podcasts.refreshEpisode(id)
        return podcasts.observeEpisode(id).first()
    }

    override suspend fun progress(targetType: String, id: String): ItemProgress? = books.observeProgress(id, targetType).first()

    override fun observeProgress(targetType: String, id: String): Flow<ItemProgress?> = books.observeProgress(id, targetType)

    override suspend fun lastListening(): Pair<String, String>? =
        when (val e = books.observeHome().first()?.continueListening?.firstOrNull()) {
            is ItemSummary -> "book" to e.id
            is SermonSummary -> "book" to e.id // a sermon plays through the book machinery with its own id
            is EpisodeSummary -> "episode" to e.id
            else -> null
        }
}

/**
 * Where a book or episode resumes (inventory 2.4 "Resume rules"). The newest write wins, and the local row has to be
 * strictly newer than the server's to beat it. A finished item starts again from 0. The result is clamped to the length.
 */
fun resumePosition(server: ItemProgress?, local: ItemProgress?, durationMs: Long): Long {
    val winner = when {
        local != null && (server == null || local.updatedAt > server.updatedAt) -> local
        else -> server
    } ?: return 0
    if (winner.isFinished) return 0
    val upper = if (durationMs > 0) durationMs else Long.MAX_VALUE
    return winner.positionMs.coerceIn(0, upper)
}

