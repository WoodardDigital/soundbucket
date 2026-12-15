package com.woodarddigital.soundbucket.books

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.BookListQuery
import com.woodarddigital.soundbucket.core.data.BooksRepository
import com.woodarddigital.soundbucket.core.data.LibraryKind
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.database.dao.BookSort
import com.woodarddigital.soundbucket.core.database.dao.BookStatus
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** What the last list request said. */
sealed interface BooksRefresh {
    data object Loading : BooksRefresh
    data object Idle : BooksRefresh
    data object Offline : BooksRefresh
    data class Failed(val code: String) : BooksRefresh
}

internal fun BooksRefresh.errorText(): String? = when (this) {
    BooksRefresh.Offline -> BOOKS_ERROR_NETWORK
    is BooksRefresh.Failed -> BOOKS_ERROR_OTHER
    else -> null
}

private fun RefreshResult.toRefresh(): BooksRefresh = when (this) {
    is RefreshResult.Ok -> BooksRefresh.Idle
    RefreshResult.Offline -> BooksRefresh.Offline
    is RefreshResult.Error -> BooksRefresh.Failed(code)
}

/** The list filter a `Books(status)` route names: `inprogress` or `finished`; anything else is All. */
internal fun booksStatusArg(value: String?): BookStatus = when (value) {
    "inprogress" -> BookStatus.IN_PROGRESS
    "finished" -> BookStatus.FINISHED
    else -> BookStatus.ALL
}

/**
 * Books list: query state (library, search, sort, status, view) -> a [BookListQuery] -> cached rows from Room. Each
 * new query refreshes page one (TTL-aware); the grid pages on demand ([loadMore]) and the series view loads every page
 * because it has to group them all.
 */
abstract class BookListViewModel internal constructor(
    private val me: MeRepository,
    private val books: BooksRepository,
    private val prefs: UiPrefs,
    network: NetworkMonitor,
    debounceMs: Long,
    /** The filter to open on (a Home "Books in progress" pin); All by default. */
    initialStatus: BookStatus = BookStatus.ALL,
    /** True for the Sermons tab: only sermons libraries, always loaded whole (they are grouped by preacher). */
    private val sermons: Boolean = false,
) : ViewModel() {

    private val queryText = MutableStateFlow("")
    private val appliedQuery = MutableStateFlow("")
    private val sort = MutableStateFlow(BookSort.ADDED)
    private val status = MutableStateFlow(initialStatus)
    private val choice = MutableStateFlow<LibraryChoice?>(null)
    private val refresh = MutableStateFlow<BooksRefresh>(BooksRefresh.Loading)
    private val loadingMore = MutableStateFlow(false)
    private val pulling = MutableStateFlow(false)
    private var manualJob: Job? = null
    private var moreJob: Job? = null

    private val view: StateFlow<BooksView> =
        if (sermons) MutableStateFlow(BooksView.SERIES)
        else prefs.booksView.stateIn(viewModelScope, SharingStarted.Eagerly, BooksView.GRID)

    /** The libraries this list can show: Books leaves sermons libraries out, Sermons shows only those. */
    private fun MeSnapshot.offered() = if (sermons) sermonLibraries else bookLibraries

    private val libraryId = combine(me.snapshot, choice) { snapshot, picked ->
        val offered = snapshot.offered()
        if (picked != null) picked.id?.takeIf { id -> offered.any { it.id == id } }
        else if (sermons) null
        else snapshot.defaultLibrary(LibraryKind.BOOK)?.id
    }.distinctUntilChanged()

    /** What the cached rows are limited to (see [BookListQuery.libraryIds]); null when nothing needs filtering. */
    private val layoutLibraryIds: Flow<Set<String>?> = me.snapshot.map { snapshot ->
        if (sermons || snapshot.sermonLibraries.isNotEmpty()) snapshot.offered().map { it.id }.toSet() else null
    }.distinctUntilChanged()

    /** Offline, "All" means what is on this phone: only downloaded books can play, so only they are listed. */
    private val effectiveStatus: Flow<BookStatus> = combine(status, network.online) { picked, online ->
        if (!online && picked == BookStatus.ALL) BookStatus.DOWNLOADED else picked
    }.distinctUntilChanged()

    /** The query the list shows right now. */
    private val query: Flow<BookListQuery> = combine(
        combine(libraryId, appliedQuery, sort, effectiveStatus, view) { lib, q, s, st, v ->
            BookListQuery(
                libraryId = lib,
                query = q.ifEmpty { null },
                sort = s,
                status = st,
                pageSize = if (v == BooksView.SERIES) BookListQuery.SERIES_PAGE_SIZE else BookListQuery.DEFAULT_PAGE_SIZE,
            )
        },
        layoutLibraryIds,
    ) { q, ids -> q.copy(layout = if (sermons) "sermons" else null, libraryIds = ids) }.distinctUntilChanged()

    /** The latest [query], for the actions that run outside the flow (pull to refresh, next page). */
    private var current = BookListQuery()

    @OptIn(ExperimentalCoroutinesApi::class)
    private val rows = query.flatMapLatest { q ->
        combine(books.observeList(q), books.observePaging(q)) { list, paging -> list to paging }
    }

    val state: StateFlow<BooksUiState> = combine(
        combine(me.snapshot, libraryId, queryText, sort, status) { snapshot, lib, text, s, st ->
            BooksUiState(
                libraries = snapshot.offered().map { LibraryOption(it.id, it.name) },
                libraryId = lib,
                query = text,
                sort = s,
                status = st,
            )
        },
        view,
        rows,
        combine(refresh, loadingMore, pulling, network.online) { r, more, pull, online -> Quad(r, more, pull, online) },
    ) { base, v, (list, _), (last, more, pull, online) ->
        val phase = when {
            list.isNotEmpty() -> BooksPhase.Content
            last == BooksRefresh.Loading -> BooksPhase.Loading
            last.errorText() != null -> BooksPhase.Error
            else -> BooksPhase.Empty
        }
        base.copy(
            view = v,
            books = list,
            phase = phase,
            errorMessage = if (phase == BooksPhase.Error) last.errorText() else null,
            loading = last == BooksRefresh.Loading || more,
            banner = if (phase == BooksPhase.Content) banner(last, online) else null,
            refreshing = pull,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), BooksUiState())

    private data class Quad<A, B, C, D>(val a: A, val b: B, val c: C, val d: D)

    init {
        viewModelScope.launch { me.refresh() }
        viewModelScope.launch {
            @OptIn(FlowPreview::class)
            queryText.debounce(debounceMs).collect { appliedQuery.value = it.trim() }
        }
        viewModelScope.launch {
            query.collectLatest { q ->
                current = q
                loadFirstPage(q, force = false)
            }
        }
        viewModelScope.launch {
            network.online.filter { it }.collect {
                val last = refresh.value
                if (last is BooksRefresh.Offline || last is BooksRefresh.Failed) loadFirstPage(current, force = false)
            }
        }
    }

    private fun banner(last: BooksRefresh, deviceOnline: Boolean): BooksBanner? = when (last) {
        BooksRefresh.Offline -> if (deviceOnline) BooksBanner(BOOKS_BANNER_OFFLINE, SbBannerKind.Offline) else null
        is BooksRefresh.Failed -> BooksBanner(BOOKS_BANNER_ERROR, SbBannerKind.Error)
        else -> null
    }

    private suspend fun loadFirstPage(q: BookListQuery, force: Boolean) {
        refresh.value = BooksRefresh.Loading
        val result = books.refreshList(q, force)
        refresh.value = result.toRefresh()
        if (result is RefreshResult.Ok && q.pageSize == BookListQuery.SERIES_PAGE_SIZE) loadEverything(q)
    }

    /** The series view groups the whole list, so it keeps asking for pages until the server has none left. */
    private suspend fun loadEverything(q: BookListQuery) {
        while (true) {
            val before = books.observePaging(q).first()
            if (!before.hasMore) return
            loadingMore.value = true
            val result = try {
                books.loadMore(q)
            } finally {
                loadingMore.value = false
            }
            if (result !is RefreshResult.Ok) {
                refresh.value = result.toRefresh()
                return
            }
            if (books.observePaging(q).first().loaded <= before.loaded) return
        }
    }

    fun setQuery(text: String) {
        queryText.value = text
    }

    fun setSort(value: BookSort) {
        sort.value = value
    }

    fun setStatus(value: BookStatus) {
        status.value = value
    }

    /** [id] null picks "All libraries". */
    fun pickLibrary(id: String?) {
        choice.value = LibraryChoice(id)
    }

    fun setView(value: BooksView) {
        if (!sermons) viewModelScope.launch { prefs.setBooksView(value) }
    }

    /** Pull to refresh and Try again: page one again, ignoring the TTL. */
    fun refresh() {
        val q = current
        manualJob?.cancel()
        manualJob = viewModelScope.launch {
            pulling.value = true
            try {
                launch { me.refresh(force = true) }
                loadFirstPage(q, force = true)
            } finally {
                pulling.value = false
            }
        }
    }

    /** The grid is near its end: load the next page unless one is on its way or everything is loaded. */
    fun loadMore() {
        if (moreJob?.isActive == true || refresh.value == BooksRefresh.Loading) return
        val q = current
        moreJob = viewModelScope.launch {
            if (!books.observePaging(q).first().hasMore) return@launch
            loadingMore.value = true
            try {
                val result = books.loadMore(q)
                if (result !is RefreshResult.Ok) refresh.value = result.toRefresh()
            } finally {
                loadingMore.value = false
            }
        }
    }

    companion object {
        const val SEARCH_DEBOUNCE_MS = 250L
    }
}

/** The Books tab. */
@HiltViewModel
class BooksViewModel internal constructor(
    me: MeRepository,
    books: BooksRepository,
    prefs: UiPrefs,
    network: NetworkMonitor,
    debounceMs: Long,
    initialStatus: BookStatus = BookStatus.ALL,
) : BookListViewModel(me, books, prefs, network, debounceMs, initialStatus, sermons = false) {
    @Inject constructor(me: MeRepository, books: BooksRepository, prefs: UiPrefs, network: NetworkMonitor, handle: SavedStateHandle) :
        this(me, books, prefs, network, BookListViewModel.SEARCH_DEBOUNCE_MS, booksStatusArg(handle["status"]))
}

/** The Sermons tab: the same list machinery over sermons libraries only. */
@HiltViewModel
class SermonsViewModel internal constructor(
    me: MeRepository,
    books: BooksRepository,
    prefs: UiPrefs,
    network: NetworkMonitor,
    debounceMs: Long,
) : BookListViewModel(me, books, prefs, network, debounceMs, BookStatus.ALL, sermons = true) {
    @Inject constructor(me: MeRepository, books: BooksRepository, prefs: UiPrefs, network: NetworkMonitor) :
        this(me, books, prefs, network, BookListViewModel.SEARCH_DEBOUNCE_MS)
}
