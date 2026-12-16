package com.woodarddigital.soundbucket.books

import com.woodarddigital.soundbucket.core.data.BookDetail
import com.woodarddigital.soundbucket.core.data.BookListQuery
import com.woodarddigital.soundbucket.core.data.BooksRepository
import com.woodarddigital.soundbucket.core.data.HomeData
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.MeUser
import com.woodarddigital.soundbucket.core.data.OutboxWriter
import com.woodarddigital.soundbucket.core.data.PageInfo
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.model.Bookmark
import com.woodarddigital.soundbucket.core.model.Chapter
import com.woodarddigital.soundbucket.core.model.ItemDetail
import com.woodarddigital.soundbucket.core.model.ItemFile
import com.woodarddigital.soundbucket.core.model.ItemProgress
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.PersonRef
import com.woodarddigital.soundbucket.core.model.SeriesRef
import com.woodarddigital.soundbucket.core.model.UserPreferences
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.map

// Shared fakes and fixtures for the Home, Books and Book detail tests (view models and screenshots).

fun library(id: String, kind: String, name: String = id) = MeLibrary(id = id, name = name, kind = kind, role = "member")

fun snapshot(
    libraries: List<MeLibrary> = listOf(library("lib-books", "book", "Audiobooks")),
    preferences: UserPreferences = UserPreferences(),
    displayName: String? = "Alice",
    podcastsDisabled: Boolean = false,
    loaded: Boolean = true,
) = MeSnapshot(
    user = if (loaded) MeUser("u1", "alice", displayName, false, false, false) else null,
    libraries = libraries,
    preferences = preferences,
    podcastsDisabled = podcastsDisabled,
)

class FakeMe(initial: MeSnapshot = snapshot()) : MeRepository {
    val flow = MutableStateFlow(initial)
    val refreshCalls = mutableListOf<Boolean>()
    override val snapshot: Flow<MeSnapshot> = flow
    override suspend fun current(): MeSnapshot = flow.value
    override suspend fun refresh(force: Boolean): RefreshResult {
        refreshCalls += force
        return RefreshResult.Ok()
    }
    override suspend fun setPodcastsDisabled(disabled: Boolean) = Unit
}

class FakeNetwork(initial: Boolean = true) : NetworkMonitor {
    val flow = MutableStateFlow(initial)
    override val online: Flow<Boolean> = flow
}

class FakeUiPrefs(initial: BooksView = BooksView.GRID) : UiPrefs {
    val flow = MutableStateFlow(initial)
    override val booksView: Flow<BooksView> = flow
    override suspend fun setBooksView(view: BooksView) {
        flow.value = view
    }
}

class FakeBooksRepository : BooksRepository {
    val home = MutableStateFlow<HomeData?>(null)
    var homeResult: RefreshResult = RefreshResult.Ok()
    val homeRefreshes = mutableListOf<Boolean>()
    val chapterByBook = mutableMapOf<String, Int?>()

    /** Every cached book; `observeList` filters nothing (the real DAO does that), tests set what they need. */
    val list = MutableStateFlow<List<ItemSummary>>(emptyList())
    val paging = MutableStateFlow(PageInfo(total = null, loaded = 0))
    var listResult: RefreshResult = RefreshResult.Ok()
    val listRefreshes = mutableListOf<Pair<BookListQuery, Boolean>>()
    val loadMores = mutableListOf<BookListQuery>()
    var onLoadMore: (BookListQuery) -> RefreshResult = { RefreshResult.Ok() }
    val observedQueries = mutableListOf<BookListQuery>()

    val detail = MutableStateFlow<BookDetail?>(null)
    var detailResult: RefreshResult = RefreshResult.Ok()
    val detailRefreshes = mutableListOf<Pair<String, Boolean>>()

    override fun observeHome(): Flow<HomeData?> = home
    override suspend fun refreshHome(force: Boolean): RefreshResult {
        homeRefreshes += force
        return homeResult
    }

    override fun observeList(query: BookListQuery): Flow<List<ItemSummary>> {
        observedQueries += query
        return list
    }

    override fun observePaging(query: BookListQuery): Flow<PageInfo> = paging
    override suspend fun refreshList(query: BookListQuery, force: Boolean): RefreshResult {
        listRefreshes += query to force
        return listResult
    }

    override suspend fun loadMore(query: BookListQuery): RefreshResult {
        loadMores += query
        return onLoadMore(query)
    }

    override fun observeDetail(id: String): Flow<BookDetail?> = detail.map { d -> d?.takeIf { it.item.id == id } }
    override suspend fun refreshDetail(id: String, force: Boolean, sermonFallback: Boolean): RefreshResult {
        detailRefreshes += id to force
        return detailResult
    }

    override fun observeProgress(targetId: String, targetType: String): Flow<ItemProgress?> =
        MutableStateFlow(null)

    override suspend fun chapterNumber(itemId: String, positionMs: Long): Int? = chapterByBook[itemId]
}

class FakeOutbox : OutboxWriter {
    data class ProgressWrite(
        val itemId: String,
        val targetType: String,
        val positionMs: Long,
        val durationMs: Long,
        val isFinished: Boolean,
    )

    data class BookmarkWrite(val itemId: String, val positionMs: Long, val note: String, val id: String, val createdAt: Long?)

    val progress = mutableListOf<ProgressWrite>()
    val bookmarkUpserts = mutableListOf<BookmarkWrite>()
    val bookmarkDeletes = mutableListOf<String>()
    var failWith: Exception? = null

    override suspend fun enqueueProgress(
        itemId: String,
        targetType: String,
        positionMs: Long,
        durationMs: Long,
        isFinished: Boolean,
        listenedMs: Long?,
        streamed: Boolean?,
        requestFlush: Boolean,
    ) {
        failWith?.let { throw it }
        progress += ProgressWrite(itemId, targetType, positionMs, durationMs, isFinished)
    }

    override suspend fun enqueueBookmarkUpsert(itemId: String, positionMs: Long, note: String, id: String, createdAt: Long?): String {
        failWith?.let { throw it }
        bookmarkUpserts += BookmarkWrite(itemId, positionMs, note, id, createdAt)
        return id
    }

    override suspend fun enqueueBookmarkDelete(id: String) {
        failWith?.let { throw it }
        bookmarkDeletes += id
    }

    override suspend fun enqueuePlay(
        trackId: String,
        contextType: String?,
        contextId: String?,
        startedAt: Long,
        listenedMs: Long,
        streamed: Boolean?,
    ): String = "play"
}

// --- fixtures ---

fun person(name: String) = PersonRef(name.lowercase().replace(' ', '-'), name)

fun book(
    id: String,
    title: String,
    authors: List<String> = listOf("Jane Austen"),
    series: List<SeriesRef> = emptyList(),
    progress: ItemProgress? = null,
    durationMs: Long = 41_700_000,
    libraryId: String = "lib-books",
    addedAt: Long = 1_700_000_000_000,
) = ItemSummary(
    id = id,
    libraryId = libraryId,
    title = title,
    authors = authors.map(::person),
    series = series,
    durationMs = durationMs,
    addedAt = addedAt,
    progress = progress,
)

fun progress(positionMs: Long, durationMs: Long = 41_700_000, finished: Boolean = false, updatedAt: Long = 1_700_000_000_000) =
    ItemProgress(positionMs, durationMs, finished, updatedAt)

fun bookDetail(
    id: String = "b1",
    title: String = "Pride and Prejudice",
    progress: ItemProgress? = null,
    chapters: List<Chapter> = defaultChapters(),
    bookmarks: List<Bookmark> = emptyList(),
    description: String? = null,
    narrators: List<String> = listOf("Rosamund Pike"),
    series: List<SeriesRef> = emptyList(),
    files: List<ItemFile> = listOf(ItemFile("f1", 0, size = 210_000_000), ItemFile("f2", 1, size = 205_000_000)),
) = ItemDetail(
    id = id,
    libraryId = "lib-books",
    title = title,
    authors = listOf(person("Jane Austen")),
    narrators = narrators.map(::person),
    series = series,
    durationMs = 41_700_000,
    progress = progress,
    description = description,
    files = files,
    chapters = chapters,
    bookmarks = bookmarks,
)

fun defaultChapters(): List<Chapter> = (0 until 8).map { i ->
    Chapter(idx = i, startMs = i * 5_200_000L, endMs = (i + 1) * 5_200_000L, title = "Chapter ${i + 1}")
}

fun bookmark(id: String, positionMs: Long, note: String = "", itemId: String = "b1", updatedAt: Long = 1_700_000_000_000) =
    Bookmark(id = id, itemId = itemId, positionMs = positionMs, note = note, createdAt = updatedAt - 1000, updatedAt = updatedAt)
