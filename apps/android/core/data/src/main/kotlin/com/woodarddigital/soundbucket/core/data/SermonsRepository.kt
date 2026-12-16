package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.EntityJson
import com.woodarddigital.soundbucket.core.database.RefJson
import com.woodarddigital.soundbucket.core.database.dao.BookDao
import com.woodarddigital.soundbucket.core.database.dao.ProgressDao
import com.woodarddigital.soundbucket.core.database.dao.SermonDao
import com.woodarddigital.soundbucket.core.database.dao.SermonStatus
import com.woodarddigital.soundbucket.core.database.dao.SyncStateDao
import com.woodarddigital.soundbucket.core.database.entity.BookEntity
import com.woodarddigital.soundbucket.core.database.entity.ProgressEntity
import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import com.woodarddigital.soundbucket.core.database.entity.SermonEntity
import com.woodarddigital.soundbucket.core.database.entity.SermonSummaryRow
import com.woodarddigital.soundbucket.core.database.entity.SermonWithProgress
import com.woodarddigital.soundbucket.core.model.PersonRef
import com.woodarddigital.soundbucket.core.model.SermonDetail
import com.woodarddigital.soundbucket.core.model.SermonFacets
import com.woodarddigital.soundbucket.core.model.SermonPlayedRequest
import com.woodarddigital.soundbucket.core.model.SermonProgress
import com.woodarddigital.soundbucket.core.model.SermonSeriesRef
import com.woodarddigital.soundbucket.core.model.SermonSummary
import com.woodarddigital.soundbucket.core.model.TargetType
import com.woodarddigital.soundbucket.core.model.ErrorCodes
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.SermonsApi
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/** What `GET /api/sermons` should list. Newest first is the only order the app shows. */
data class SermonListQuery(
    val preacherId: String? = null,
    val seriesId: String? = null,
    val query: String? = null,
    val status: SermonStatus = SermonStatus.ALL,
    val pageSize: Int = DEFAULT_PAGE_SIZE,
) {
    companion object {
        const val DEFAULT_PAGE_SIZE = 50
    }
}

/** A sermon for the detail screen. [hasDetail] is false while only list data is cached (no files, no download size yet). */
data class SermonDetailData(val sermon: SermonDetail, val hasDetail: Boolean, val sizeBytes: Long)

interface SermonsRepository {
    /** Every cached sermon matching [query], newest preached first; grows as pages load. Works offline. */
    fun observeList(query: SermonListQuery): Flow<List<SermonSummary>>
    fun observePaging(query: SermonListQuery): Flow<PageInfo>

    /** The preacher and series chips from the last answer; series are narrowed by [preacherId] as the server does. */
    fun observeFacets(preacherId: String?): Flow<SermonFacets>

    /** Loads page one (subject to the TTL) and prunes what it no longer returns. */
    suspend fun refreshList(query: SermonListQuery, force: Boolean = false): RefreshResult

    /** Loads the next page; does nothing when everything is loaded. */
    suspend fun loadMore(query: SermonListQuery): RefreshResult

    fun observeDetail(id: String): Flow<SermonDetailData?>
    suspend fun refreshDetail(id: String, force: Boolean = false): RefreshResult

    /** True when [id] is a cached sermon (so a book route for it should open the sermon instead). */
    suspend fun isSermon(id: String): Boolean

    /**
     * Mark played (position at the end) or unplayed (position 0). Online it asks the server and stores the answer; when
     * the server cannot be reached it is written through the progress outbox (the same row the player uses), so it
     * works offline and reaches the server on the next sync. Either way the local progress changes before this returns.
     */
    suspend fun setPlayed(id: String, played: Boolean): RefreshResult
}

@Singleton
class RoomSermonsRepository @Inject internal constructor(
    private val api: SermonsApi,
    private val sermons: SermonDao,
    private val books: BookDao,
    private val progress: ProgressDao,
    private val outbox: OutboxWriter,
    private val syncState: SyncStateDao,
    private val gate: CacheGate,
    private val time: TimeProvider,
) : SermonsRepository {

    override fun observeList(query: SermonListQuery): Flow<List<SermonSummary>> =
        sermons.observeList(listKey(query), query.preacherId, query.seriesId, query.query, query.status)
            .map { rows -> rows.map { it.toSummary() } }

    override fun observePaging(query: SermonListQuery): Flow<PageInfo> = gate.observeInfo(listKey(query))

    override fun observeFacets(preacherId: String?): Flow<SermonFacets> =
        syncState.observe(facetsKey(preacherId)).map { text ->
            text?.let { runCatching { StoreJson.json.decodeFromString(SermonFacets.serializer(), it) }.getOrNull() } ?: SermonFacets()
        }.distinctUntilChanged()

    // The Downloaded filter is local only: it never asks the server (and so works with no connection).
    override suspend fun refreshList(query: SermonListQuery, force: Boolean): RefreshResult =
        if (query.status == SermonStatus.DOWNLOADED) RefreshResult.Ok(refreshed = false)
        else gate.refreshFirstPage(listKey(query), Ttl.LIST_MS, force, query.pageSize) { offset, limit ->
            fetchPage(query, offset, limit)
        }

    override suspend fun loadMore(query: SermonListQuery): RefreshResult =
        if (query.status == SermonStatus.DOWNLOADED) RefreshResult.Ok(refreshed = false)
        else gate.loadMore(listKey(query), Ttl.LIST_MS, query.pageSize) { offset, limit -> fetchPage(query, offset, limit) }

    private suspend fun fetchPage(query: SermonListQuery, offset: Int, limit: Int): PageResult {
        val r = try {
            api.sermons(
                preacher = query.preacherId,
                series = query.seriesId,
                q = query.query?.trim()?.ifEmpty { null },
                status = query.status.wire(),
                sort = "newest",
                limit = limit,
                offset = offset,
            )
        } catch (e: ApiException) {
            // The server refuses search text with nothing searchable in it (400 invalid_request): that is "no results".
            if (e.code != ErrorCodes.INVALID_REQUEST || query.query.isNullOrBlank()) throw e
            return PageResult(0, 0)
        }
        storeSummaries(r.items)
        val key = listKey(query)
        if (offset == 0) sermons.replaceMembers(key, r.items.map { it.id }, wholeList = r.items.size >= r.total)
        else sermons.appendMembers(key, r.items.map { it.id })
        // The chips come from the first answer of each preacher scope; later pages carry the same facets.
        syncState.set(facetsKey(query.preacherId), StoreJson.json.encodeToString(SermonFacets.serializer(), r.facets))
        return PageResult(r.items.size, r.total)
    }

    /** Writes list rows (the detail columns survive) and merges the summaries' progress; a newer local write wins. */
    private suspend fun storeSummaries(items: List<SermonSummary>) {
        if (items.isEmpty()) return
        sermons.upsertSummaries(items.map { it.toRow() })
        val rows = items.mapNotNull { s -> s.progress?.toEntity(s.id) }
        if (rows.isNotEmpty()) progress.upsertAllIfNewer(rows)
    }

    override fun observeDetail(id: String): Flow<SermonDetailData?> = combine(
        sermons.observeById(id),
        books.observeFiles(id),
        progress.observe(ProgressTargetType.BOOK, id),
    ) { sermon, files, p ->
        sermon?.let {
            val detail = it.toDetail(p, files.map { f -> f.toModel() })
            SermonDetailData(detail, hasDetail = it.detailFetchedAt != null, sizeBytes = files.sumOf { f -> f.size })
        }
    }

    override suspend fun refreshDetail(id: String, force: Boolean): RefreshResult =
        gate.refresh("sermon:$id", Ttl.DETAIL_MS, force) {
            val d = api.sermon(id)
            storeSermonDetail(d)
            null
        }

    /**
     * Stores a fetched sermon: the `sermons` row, and the same sermon as a playback row in the book tables. The player,
     * the downloads and the progress outbox only know books (the server plays sermons through the book routes with the
     * sermon's id), so they read the files from there. The Books list never shows these rows: it leaves out every
     * library whose layout is `sermons`.
     */
    internal suspend fun storeSermonDetail(d: SermonDetail) = storeSermonDetail(sermons, books, progress, d, time.now())

    override suspend fun isSermon(id: String): Boolean = sermons.exists(id)

    override suspend fun setPlayed(id: String, played: Boolean): RefreshResult {
        val known = sermons.getById(id)
        val local = progress.get(ProgressTargetType.BOOK, id)
        val duration = known?.durationMs?.takeIf { it > 0 } ?: local?.durationMs?.takeIf { it > 0 } ?: 0L
        return try {
            val answer = api.setPlayed(id, SermonPlayedRequest(played))
            // The tap is the newest write on this phone, whatever clock the answer carries.
            val at = maxOf(answer.updatedAt, (local?.clientUpdatedAt ?: 0) + 1)
            progress.upsertIfNewer(answer.toEntity(id, duration).copy(clientUpdatedAt = at, serverUpdatedAt = answer.updatedAt))
            RefreshResult.Ok()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            val failure = e.toRefreshResult()
            // A server that cannot be reached (or has no such route yet) must not lose the tap: queue the same write.
            val queueable = failure is RefreshResult.Offline || failure is RefreshResult.Error && failure.status >= 500
            if (!queueable) return failure
            outbox.enqueueProgress(
                itemId = id,
                targetType = TargetType.BOOK,
                positionMs = if (played) duration else 0,
                durationMs = duration,
                isFinished = played,
            )
            RefreshResult.Ok()
        }
    }

    private fun listKey(q: SermonListQuery) =
        "sermons:list:${q.preacherId ?: "all"}:${q.seriesId ?: "all"}:${q.status.name.lowercase()}:" +
            q.query?.trim()?.lowercase().orEmpty()

    private fun facetsKey(preacherId: String?) = "sermons:facets:${preacherId ?: "all"}"
}

private fun SermonStatus.wire(): String? = when (this) {
    SermonStatus.ALL, SermonStatus.DOWNLOADED -> null
    SermonStatus.UNPLAYED -> "unplayed"
    SermonStatus.IN_PROGRESS -> "inprogress"
    SermonStatus.PLAYED -> "played"
}

// --- mappers ---

internal fun SermonSummary.toRow() = SermonSummaryRow(
    id = id,
    libraryId = libraryId,
    title = title,
    preacherId = preacher?.id,
    preacherName = preacher?.name,
    seriesId = series?.id,
    seriesName = series?.name,
    seriesPosition = series?.position,
    preachedOn = preachedOn,
    durationMs = durationMs,
    coverHash = coverKey,
    addedAt = addedAt,
)

internal fun SermonDetail.toEntity(fetchedAt: Long) = SermonEntity(
    id = id,
    libraryId = libraryId,
    title = title,
    preacherId = preacher?.id,
    preacherName = preacher?.name,
    seriesId = series?.id,
    seriesName = series?.name,
    seriesPosition = series?.position,
    preachedOn = preachedOn,
    durationMs = durationMs,
    coverHash = coverKey,
    addedAt = addedAt,
    canDownload = canDownload,
    detailFetchedAt = fetchedAt,
)

/** The book-table copy of a sermon the player and the downloads read. The preacher stands in as the author. */
internal fun SermonDetail.toPlaybackBook(fetchedAt: Long): BookEntity {
    val people = listOfNotNull(preacher?.let { RefJson(it.id, it.name) })
    return BookEntity(
        id = id,
        libraryId = libraryId,
        title = title,
        subtitle = null,
        authorsJson = EntityJson.refs(people),
        narratorsJson = EntityJson.refs(emptyList()),
        seriesJson = "[]",
        authorsText = EntityJson.namesText(people),
        durationMs = durationMs ?: files.sumOf { it.durationMs },
        coverHash = coverKey,
        addedAt = addedAt,
        canDownload = canDownload,
        detailFetchedAt = fetchedAt,
    )
}

internal fun SermonWithProgress.toSummary() = sermon.toSummary(progress)

internal fun SermonEntity.toSummary(progress: ProgressEntity?) = SermonSummary(
    id = id,
    libraryId = libraryId,
    title = title,
    // Seeded rows (the 5 -> 6 upgrade) have the name before the id.
    preacher = preacherName?.let { PersonRef(preacherId.orEmpty(), it) },
    series = seriesId?.let { SermonSeriesRef(it, seriesName.orEmpty(), seriesPosition) },
    preachedOn = preachedOn,
    durationMs = durationMs,
    // The hash is all the app needs: covers are asked for by id and hash (see `coverUrl` in core/network).
    coverHash = coverHash,
    progress = progress?.toSermonProgress(),
    addedAt = addedAt,
)

internal fun SermonEntity.toDetail(progress: ProgressEntity?, files: List<com.woodarddigital.soundbucket.core.model.ItemFile>) = SermonDetail(
    id = id,
    libraryId = libraryId,
    title = title,
    // Seeded rows (the 5 -> 6 upgrade) have the name before the id.
    preacher = preacherName?.let { PersonRef(preacherId.orEmpty(), it) },
    series = seriesId?.let { SermonSeriesRef(it, seriesName.orEmpty(), seriesPosition) },
    preachedOn = preachedOn,
    durationMs = durationMs,
    coverHash = coverHash,
    progress = progress?.toSermonProgress(),
    addedAt = addedAt,
    canDownload = canDownload ?: false,
    files = files,
)

internal fun ProgressEntity.toSermonProgress() = SermonProgress(positionMs, durationMs, isFinished, clientUpdatedAt)

/** `finishedAt` is not in a summary; a played one gets its write time. */
internal fun SermonProgress.toEntity(sermonId: String, fallbackDurationMs: Long = 0) = ProgressEntity(
    targetType = ProgressTargetType.BOOK,
    targetId = sermonId,
    positionMs = positionMs,
    durationMs = durationMs.takeIf { it > 0 } ?: fallbackDurationMs,
    isFinished = played,
    finishedAt = if (played) updatedAt else null,
    clientUpdatedAt = updatedAt,
)

/** The writes of a fetched sermon detail (see [RoomSermonsRepository.storeSermonDetail]); [sermons] null skips the `sermons` row. */
internal suspend fun storeSermonDetail(sermons: SermonDao?, books: BookDao, progress: ProgressDao, d: SermonDetail, now: Long) {
    sermons?.upsert(d.toEntity(now))
    books.replaceDetail(d.toPlaybackBook(now), d.files.map { it.toEntity(d.id) }, emptyList())
    d.progress?.let { progress.upsertIfNewer(it.toEntity(d.id)) }
}

/**
 * Refreshes a book detail. Sermons are books to the player and the downloads but `/api/items/:id` does not serve them, so
 * a cached sermon id (or a 404 for an id nobody cached) goes to the sermon route, which also writes the playback rows.
 */
suspend fun refreshBookOrSermon(books: BooksRepository, sermons: SermonsRepository, id: String, force: Boolean): RefreshResult {
    if (sermons.isSermon(id)) return sermons.refreshDetail(id, force)
    val result = books.refreshDetail(id, force, sermonFallback = false)
    return if (result is RefreshResult.Error && result.status == 404) sermons.refreshDetail(id, force).takeIf { it.isSuccess } ?: result else result
}
