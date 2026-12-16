package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.AlbumDao
import com.woodarddigital.soundbucket.core.database.dao.BookDao
import com.woodarddigital.soundbucket.core.database.dao.BookSort
import com.woodarddigital.soundbucket.core.database.dao.BookStatus
import com.woodarddigital.soundbucket.core.database.dao.BookmarkDao
import com.woodarddigital.soundbucket.core.database.dao.HomeRowDao
import com.woodarddigital.soundbucket.core.database.dao.SyncStateDao
import com.woodarddigital.soundbucket.core.database.dao.OutboxDao
import com.woodarddigital.soundbucket.core.database.dao.PodcastDao
import com.woodarddigital.soundbucket.core.database.dao.SermonDao
import com.woodarddigital.soundbucket.core.database.dao.ProgressDao
import com.woodarddigital.soundbucket.core.database.entity.HomeRowEntity
import com.woodarddigital.soundbucket.core.database.entity.ProgressEntity
import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.Chapter
import com.woodarddigital.soundbucket.core.model.ContinueListeningEntry
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.HomeCardProgress
import com.woodarddigital.soundbucket.core.model.HomeResolvedRow
import com.woodarddigital.soundbucket.core.model.HomeResponse
import com.woodarddigital.soundbucket.core.model.ItemDetail
import com.woodarddigital.soundbucket.core.model.ItemProgress
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.RecentlyAddedEntry
import com.woodarddigital.soundbucket.core.model.SermonSummary
import com.woodarddigital.soundbucket.core.model.ShortcutTile
import com.woodarddigital.soundbucket.core.model.SyncBookmarkOp
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.ItemsApi
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** What `GET /api/books` should list. [descending] defaults to the sort's natural direction. */
data class BookListQuery(
    val libraryId: String? = null,
    val query: String? = null,
    val sort: BookSort = BookSort.ADDED,
    val descending: Boolean = sort.defaultDescending,
    val status: BookStatus = BookStatus.ALL,
    /** 50 for the grid; the series view (which needs the whole list to group) uses 200. */
    val pageSize: Int = DEFAULT_PAGE_SIZE,
    /** `sermons` asks the server for sermons only; null leaves the parameter out (the server's Books default). */
    val layout: String? = null,
    /**
     * Libraries the cached rows are limited to (the Books tab leaves sermons libraries out, the Sermons tab keeps only
     * them); null means no limit. The server filters the same way when online.
     */
    val libraryIds: Set<String>? = null,
) {
    companion object {
        const val DEFAULT_PAGE_SIZE = 50
        const val SERIES_PAGE_SIZE = 200
    }
}

/** The Home screen's data. [continueListening] carries live progress from the progress table. */
data class HomeData(
    val continueListening: List<ContinueListeningEntry> = emptyList(),
    val recentlyAdded: List<RecentlyAddedEntry> = emptyList(),
    val shortcuts: List<ShortcutTile> = emptyList(),
    val newEpisodes: List<EpisodeSummary> = emptyList(),
    /** The member's customized rows; null when the server sent none (an older server), so Home draws the four fixed ones. */
    val rows: List<HomeResolvedRow>? = null,
) {
    val isEmpty: Boolean
        get() = continueListening.isEmpty() && recentlyAdded.isEmpty() && shortcuts.isEmpty() && newEpisodes.isEmpty()
}

/**
 * A book for the detail screen. [hasDetail] is false while only list data (title, cover, authors) is cached, so the
 * screen can draw a header and show a spinner for the files and chapters.
 */
data class BookDetail(val item: ItemDetail, val hasDetail: Boolean)

interface BooksRepository {
    // --- home (`GET /api/home`) ---

    /** Cached home, progress overlaid live; null until the first successful load. */
    fun observeHome(): Flow<HomeData?>
    suspend fun refreshHome(force: Boolean = false): RefreshResult

    // --- list ---

    /** Every cached book matching [query], ordered locally; grows as pages load. Never empty just because offline. */
    fun observeList(query: BookListQuery): Flow<List<ItemSummary>>
    fun observePaging(query: BookListQuery): Flow<PageInfo>

    /** Loads page one (subject to the TTL). Pull-to-refresh and "Try again" pass `force = true`. */
    suspend fun refreshList(query: BookListQuery, force: Boolean = false): RefreshResult

    /** Loads the next page; does nothing when [PageInfo.hasMore] is false. */
    suspend fun loadMore(query: BookListQuery): RefreshResult

    // --- detail ---

    fun observeDetail(id: String): Flow<BookDetail?>
    /**
     * [sermonFallback]: when the server has no book with this id (404), a sermon of that id is fetched from the sermon
     * route and cached for playback (a book route, a pin or a download row can still carry a sermon's id). Callers that
     * handle sermons themselves pass false.
     */
    suspend fun refreshDetail(id: String, force: Boolean = false, sermonFallback: Boolean = true): RefreshResult

    /** The saved position of a book or an episode. */
    fun observeProgress(targetId: String, targetType: String = ProgressTargetType.BOOK): Flow<ItemProgress?>

    /** 1-based chapter number at [positionMs] from the cached chapters, or null when none are cached. */
    suspend fun chapterNumber(itemId: String, positionMs: Long): Int?
}

/**
 * 1-based number of the chapter containing [positionMs]: the last chapter that starts at or before it (the first
 * chapter when the position is before the first start). Null when there are no chapters.
 */
fun chapterNumberAt(chapters: List<Chapter>, positionMs: Long): Int? {
    if (chapters.isEmpty()) return null
    val sorted = chapters.sortedBy { it.idx }
    val i = sorted.indexOfLast { it.startMs <= positionMs }
    return if (i < 0) 1 else i + 1
}

@Singleton
class RoomBooksRepository @Inject internal constructor(
    private val api: ItemsApi,
    private val books: BookDao,
    private val bookmarks: BookmarkDao,
    private val progress: ProgressDao,
    private val homeRows: HomeRowDao,
    private val albums: AlbumDao,
    private val podcasts: PodcastDao,
    private val outbox: OutboxDao,
    private val gate: CacheGate,
    private val time: TimeProvider,
    private val syncState: SyncStateDao,
    /** With the sermons table a sermon found through the fallback is also known as one (no default needed by Hilt). */
    private val sermonDao: SermonDao? = null,
) : BooksRepository {

    // --- home ---

    override fun observeHome(): Flow<HomeData?> = combine(
        homeRows.observe(HOME_KEY),
        progress.observeAll(ProgressTargetType.BOOK),
        progress.observeAll(ProgressTargetType.EPISODE),
        syncState.observe(HomeHidden.KEY),
    ) { row, bookProgress, episodeProgress, hiddenJson ->
        val home = row?.let { decodeHome(it.json) } ?: return@combine null
        overlay(home, bookProgress.associateBy { it.targetId }, episodeProgress.associateBy { it.targetId }, HomeHidden.decode(hiddenJson))
    }.distinctUntilChanged()

    override suspend fun refreshHome(force: Boolean): RefreshResult = gate.refresh(HOME_KEY, Ttl.HOME_MS, force) {
        // Read before the fetch: a hide that goes out while home is on the wire may be missing from this answer.
        val waiting = HomeHidden.pendingHides(outbox)
        val home = api.home()
        storeHome(home)
        // The server now leaves out every hide it has; keep only the ones it may not have yet.
        val hidden = HomeHidden.get(syncState)
        if (hidden.isNotEmpty()) HomeHidden.set(syncState, hidden intersect waiting)
        null
    }

    private suspend fun storeHome(home: HomeResponse) {
        val items = mutableListOf<ItemSummary>()
        val episodes = mutableListOf<EpisodeSummary>()
        val albumList = mutableListOf<AlbumSummary>()
        val sermonCards = mutableListOf<SermonSummary>()
        home.continueListening.forEach {
            when (it) {
                is ItemSummary -> items += it
                is EpisodeSummary -> episodes += it
                is SermonSummary -> sermonCards += it
            }
        }
        home.recentlyAdded.forEach {
            when (it) {
                is ItemSummary -> items += it
                is AlbumSummary -> albumList += it
            }
        }
        episodes += home.newEpisodes
        storeBookSummaries(items)
        // A sermon card keeps its progress (the player reads it as a book's) but never becomes a book row.
        sermonCards.mapNotNull { s -> s.progress?.toEntity(s.id) }.takeIf { it.isNotEmpty() }?.let { progress.upsertAllIfNewer(it) }
        if (albumList.isNotEmpty()) albums.upsertSummaries(albumList.map { it.toRow() })
        if (episodes.isNotEmpty()) {
            podcasts.upsertEpisodeSummaries(episodes.map { it.toRow() }, episodes.preserveStates())
            episodes.mapNotNull { e -> e.progress?.toEntity(e.id) }.let { progress.upsertAllIfNewer(it) }
        }
        homeRows.upsert(HomeRowEntity(HOME_KEY, encodeHome(home), time.now()))
    }

    // --- list ---

    override fun observeList(query: BookListQuery): Flow<List<ItemSummary>> =
        books.observeList(query.libraryId, query.query, query.sort, query.descending, query.status)
            .map { rows ->
                rows.filter { query.libraryIds == null || it.book.libraryId in query.libraryIds }
                    .map { it.book.toSummary(it.progress) }
            }

    override fun observePaging(query: BookListQuery): Flow<PageInfo> = gate.observeInfo(listKey(query))

    // The Downloaded filter is local only: it never asks the server (and so works with no connection).
    override suspend fun refreshList(query: BookListQuery, force: Boolean): RefreshResult =
        if (query.status == BookStatus.DOWNLOADED) RefreshResult.Ok(refreshed = false)
        else gate.refreshFirstPage(listKey(query), Ttl.LIST_MS, force, query.pageSize) { offset, limit ->
            fetchPage(query, offset, limit)
        }

    override suspend fun loadMore(query: BookListQuery): RefreshResult =
        if (query.status == BookStatus.DOWNLOADED) RefreshResult.Ok(refreshed = false)
        else gate.loadMore(listKey(query), Ttl.LIST_MS, query.pageSize) { offset, limit -> fetchPage(query, offset, limit) }

    private suspend fun fetchPage(query: BookListQuery, offset: Int, limit: Int): PageResult {
        val r = api.items(
            library = query.libraryId,
            q = query.query?.trim()?.ifEmpty { null },
            sort = query.sort.wire(),
            order = if (query.descending) "desc" else "asc",
            status = query.status.wire(),
            limit = limit,
            offset = offset,
            layout = query.layout,
        )
        storeBookSummaries(r.items)
        return PageResult(r.items.size, r.total)
    }

    /** Writes list rows (detail columns survive) and merges the summaries' progress; local newer writes win by LWW. */
    private suspend fun storeBookSummaries(items: List<ItemSummary>) {
        if (items.isEmpty()) return
        books.upsertSummaries(items.map { it.toRow() })
        val rows = items.mapNotNull { s -> s.progress?.toEntity(ProgressTargetType.BOOK, s.id) }
        if (rows.isNotEmpty()) progress.upsertAllIfNewer(rows)
    }

    // --- detail ---

    @OptIn(ExperimentalCoroutinesApi::class)
    override fun observeDetail(id: String): Flow<BookDetail?> = combine(
        books.observeById(id),
        books.observeFiles(id),
        books.observeChapters(id),
        bookmarks.observeForItem(id),
        progress.observe(ProgressTargetType.BOOK, id),
    ) { book, files, chapters, marks, p ->
        book?.let { BookDetail(it.toDetail(p, files, chapters, marks), hasDetail = it.detailFetchedAt != null) }
    }

    override suspend fun refreshDetail(id: String, force: Boolean, sermonFallback: Boolean): RefreshResult =
        gate.refresh("book:$id", Ttl.DETAIL_MS, force) {
            val d = try {
                api.item(id)
            } catch (e: ApiException) {
                if (!sermonFallback || e.status != 404) throw e
                // Not a book: it may be a sermon (`/api/items/:id` does not serve those). Keep the book's 404 when it is not.
                val sermon = try { api.sermon(id) } catch (_: ApiException) { throw e }
                storeSermonDetail(sermonDao, books, progress, sermon, time.now())
                return@refresh null
            }
            books.replaceDetail(d.toEntity(time.now()), d.files.map { it.toEntity(id) }, d.chapters.map { it.toEntity(id) })
            d.progress?.let { progress.upsertIfNewer(it.toEntity(ProgressTargetType.BOOK, id)) }
            reconcileBookmarks(id, d)
            null
        }

    /**
     * The detail response is the server's live bookmark set for the book, so it also tells us about bookmarks deleted
     * on another device (`/api/sync` never pushes those). A local bookmark the server no longer lists is removed
     * unless a write for it is still waiting in the outbox; a server bookmark is not stored over a newer pending
     * local write or delete.
     */
    private suspend fun reconcileBookmarks(itemId: String, detail: ItemDetail) {
        val serverIds = detail.bookmarks.map { it.id }.toSet()
        for (b in detail.bookmarks) {
            if (pendingNewer(b.id, b.updatedAt)) continue
            bookmarks.upsertIfNotOlder(b.copy(deletedAt = null).toEntity())
        }
        for (local in bookmarks.getAllForItem(itemId)) {
            if (local.deletedAt != null || local.id in serverIds) continue
            if (outbox.findByDedupeKey(BOOKMARK_KEY + local.id) == null) bookmarks.hardDelete(local.id)
        }
    }

    private suspend fun pendingNewer(bookmarkId: String, incomingUpdatedAt: Long): Boolean {
        val row = outbox.findByDedupeKey(BOOKMARK_KEY + bookmarkId) ?: return false
        val op = runCatching { StoreJson.json.decodeFromString(SyncBookmarkOp.serializer(), row.payload) }.getOrNull()
            ?: return false
        return op.clientUpdatedAt > incomingUpdatedAt
    }

    override fun observeProgress(targetId: String, targetType: String): Flow<ItemProgress?> =
        progress.observe(targetType, targetId).map { it?.toItemProgress() }.distinctUntilChanged()

    override suspend fun chapterNumber(itemId: String, positionMs: Long): Int? =
        chapterNumberAt(books.getChapters(itemId).map { it.toModel() }, positionMs)

    // --- home json ---

    private fun encodeHome(home: HomeResponse): String {
        val json = StoreJson.json
        fun entry(e: Any): JsonElement = when (e) {
            is ItemSummary -> json.encodeToJsonElement(ItemSummary.serializer(), e)
            is EpisodeSummary -> json.encodeToJsonElement(EpisodeSummary.serializer(), e)
            // The stored copy must decode again, so it carries the kind the server sent.
            is SermonSummary -> JsonObject(json.encodeToJsonElement(SermonSummary.serializer(), e).jsonObject + ("kind" to JsonPrimitive("sermon")))
            is AlbumSummary -> json.encodeToJsonElement(AlbumSummary.serializer(), e)
            else -> error("unknown home entry ${e::class}")
        }
        val obj = buildJsonObject {
            put("continueListening", JsonArray(home.continueListening.map(::entry)))
            put("recentlyAdded", JsonArray(home.recentlyAdded.map(::entry)))
            put(
                "shortcuts",
                JsonArray(home.shortcuts.map { json.encodeToJsonElement(ShortcutTile.serializer(), it) }),
            )
            put(
                "newEpisodes",
                JsonArray(home.newEpisodes.map { json.encodeToJsonElement(EpisodeSummary.serializer(), it) }),
            )
            home.rows?.let {
                put("rows", JsonArray(it.map { r -> json.encodeToJsonElement(HomeResolvedRow.serializer(), r) }))
            }
        }
        return json.encodeToString(JsonObject.serializer(), obj)
    }

    private fun decodeHome(text: String): HomeData? =
        runCatching { StoreJson.json.decodeFromString(HomeResponse.serializer(), text) }.getOrNull()?.let {
            HomeData(it.continueListening, it.recentlyAdded, it.shortcuts, it.newEpisodes, it.rows)
        }

    /**
     * Continue-listening rows show live progress (the progress table holds local writes merged by last-write-wins),
     * newest listen first. A row that is finished locally drops out, so finishing a book does not leave it on the strip
     * until the next refresh.
     */
    private fun overlay(
        home: HomeData,
        bookProgress: Map<String, ProgressEntity>,
        episodeProgress: Map<String, ProgressEntity>,
        hidden: Set<String>,
    ): HomeData {
        fun updatedAt(e: ContinueListeningEntry): Long = when (e) {
            is ItemSummary -> e.progress?.updatedAt ?: 0
            is EpisodeSummary -> e.progress?.updatedAt ?: 0
            is SermonSummary -> e.progress?.updatedAt ?: 0
        }
        val rows = home.continueListening.mapNotNull { e ->
            when (e) {
                is ItemSummary -> bookProgress[e.id]?.let { e.copy(progress = it.toItemProgress()) } ?: e
                is EpisodeSummary -> episodeProgress[e.id]?.let { e.copy(progress = it.toEpisodeProgress()) } ?: e
                is SermonSummary -> bookProgress[e.id]?.let { e.copy(progress = it.toSermonProgress()) } ?: e
            }
        }.filterNot { e ->
            when (e) {
                is ItemSummary -> e.progress?.isFinished == true
                is EpisodeSummary -> e.progress?.isFinished == true || e.id in hidden
                is SermonSummary -> e.progress?.played == true
            }
        }.sortedByDescending(::updatedAt)
        // Played (here or elsewhere) and hidden episodes leave New episodes too, as the server does on the next fetch.
        val fresh = home.newEpisodes
            .map { e -> episodeProgress[e.id]?.let { e.copy(progress = it.toEpisodeProgress()) } ?: e }
            .filterNot { it.progress?.isFinished == true || it.id in hidden }
        return home.copy(continueListening = rows, newEpisodes = fresh, rows = home.rows?.map { overlayRow(it, bookProgress, episodeProgress, hidden) })
    }

    /** The same live progress and the same drops as the fixed lists, for the cards of a customized row. */
    private fun overlayRow(
        row: HomeResolvedRow,
        bookProgress: Map<String, ProgressEntity>,
        episodeProgress: Map<String, ProgressEntity>,
        hidden: Set<String>,
    ): HomeResolvedRow {
        if (row.kind == "pinned" || row.kind == "shortcuts" || row.kind == "recently_added") return row
        val cards = row.items.mapNotNull { card ->
            val id = card.id ?: return@mapNotNull card
            val saved = when (card.type) {
                "book", "sermon" -> bookProgress[id]
                "episode" -> episodeProgress[id]
                else -> null
            }
            val live = saved?.let { HomeCardProgress(it.positionMs, it.durationMs, it.isFinished, it.clientUpdatedAt) } ?: card.progress
            when {
                card.type == "episode" && id in hidden -> null
                live?.done == true -> null
                else -> if (saved != null) card.copy(progress = live) else card
            }
        }
        return row.copy(items = cards)
    }

    private fun listKey(q: BookListQuery) =
        "books:list:${q.layout?.let { "$it:" }.orEmpty()}${q.libraryId ?: "all"}:${q.sort.wire()}:${if (q.descending) "desc" else "asc"}:" +
            "${q.status.wire() ?: "all"}:${q.query?.trim()?.lowercase().orEmpty()}"

    companion object {
        const val HOME_KEY = "home:main"
        internal const val BOOKMARK_KEY = "bookmark:"
    }
}

private fun BookSort.wire(): String = when (this) {
    BookSort.ADDED -> "added"
    BookSort.TITLE -> "title"
    BookSort.AUTHOR -> "author"
    BookSort.PROGRESS -> "progress"
}

/** The server's `status` filter; null for "all" so the parameter is left out. */
private fun BookStatus.wire(): String? = when (this) {
    BookStatus.ALL -> null
    BookStatus.IN_PROGRESS -> "inprogress"
    BookStatus.NOT_STARTED -> "notstarted"
    BookStatus.FINISHED -> "finished"
    BookStatus.DOWNLOADED -> null
}
