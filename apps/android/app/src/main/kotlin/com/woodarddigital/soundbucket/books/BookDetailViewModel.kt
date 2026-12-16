package com.woodarddigital.soundbucket.books

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.navigation.toRoute
import com.woodarddigital.soundbucket.core.data.BooksRepository
import com.woodarddigital.soundbucket.core.data.OutboxWriter
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.data.SermonsRepository
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.model.Bookmark
import com.woodarddigital.soundbucket.core.model.TargetType
import com.woodarddigital.soundbucket.core.player.NoopPlayerClient
import com.woodarddigital.soundbucket.core.player.PlayerClient
import com.woodarddigital.soundbucket.nav.BookDetail as BookDetailRoute
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import com.woodarddigital.soundbucket.core.data.BookDetail as BookDetailData

/** What the last `refreshDetail` said. A 404 is its own case: the book is gone from the server. */
sealed interface DetailRefresh {
    data object Loading : DetailRefresh
    data object Idle : DetailRefresh
    data object Offline : DetailRefresh
    data object NotFound : DetailRefresh
    data class Failed(val code: String) : DetailRefresh
}

/** Which screen to show for the cached [data] and the last refresh. */
fun detailPhase(data: BookDetailData?, refresh: DetailRefresh): Pair<BookDetailPhase, BookFailure?> = when {
    refresh == DetailRefresh.NotFound -> BookDetailPhase.Failure to BookFailure.NotFound
    data == null -> when (refresh) {
        DetailRefresh.Offline -> BookDetailPhase.Failure to BookFailure.Offline
        is DetailRefresh.Failed -> BookDetailPhase.Failure to BookFailure.Error
        else -> BookDetailPhase.Loading to null
    }
    // Only list data is cached and the full record cannot be fetched: nothing to show for chapters and files.
    !data.hasDetail && refresh == DetailRefresh.Offline -> BookDetailPhase.Failure to BookFailure.Offline
    !data.hasDetail && refresh is DetailRefresh.Failed -> BookDetailPhase.Failure to BookFailure.Error
    else -> BookDetailPhase.Content to null
}

/**
 * Book detail: the cached book (with live progress and bookmarks) from Room, refreshed on open and on pull. The two
 * writes of this screen go through [OutboxWriter], so they work offline: Mark as finished / unfinished, and deleting
 * a bookmark (with Undo, which writes the same bookmark back).
 */
@HiltViewModel
class BookDetailViewModel internal constructor(
    private val id: String,
    private val books: BooksRepository,
    private val outbox: OutboxWriter,
    network: NetworkMonitor,
    private val player: PlayerClient = NoopPlayerClient,
    /** How long a pause's own progress write gets to land before a reset (tests pass 0). */
    private val settleMs: Long = PAUSE_SETTLE_MS,
    /** Lets a sermon's id that reaches this screen (a tile, a pin, a download row) go to Sermon detail instead. */
    private val sermons: SermonsRepository? = null,
    private val nowMs: () -> Long,
) : ViewModel() {
    @Inject constructor(
        savedStateHandle: SavedStateHandle,
        books: BooksRepository,
        outbox: OutboxWriter,
        network: NetworkMonitor,
        player: PlayerClient,
        sermons: SermonsRepository,
    ) : this(savedStateHandle.toRoute<BookDetailRoute>().id, books, outbox, network, player, PAUSE_SETTLE_MS, sermons, System::currentTimeMillis)

    /** The book this screen shows (the player is started with it). */
    val bookId: String get() = id

    private val refresh = MutableStateFlow<DetailRefresh>(DetailRefresh.Loading)
    private val tab = MutableStateFlow(BookTab.Chapters)
    private val expanded = MutableStateFlow(false)
    private val pulling = MutableStateFlow(false)
    private var job: Job? = null

    private val events = Channel<DetailMessage>(Channel.BUFFERED)

    private val sermonRedirect = MutableStateFlow(false)

    /** True once the id turned out to be a sermon: the screen replaces itself with Sermon detail. */
    val isSermon: StateFlow<Boolean> = sermonRedirect

    /** Snackbar messages, each delivered once. */
    val messages: Flow<DetailMessage> = events.receiveAsFlow()

    val state: StateFlow<BookDetailUiState> = combine(
        books.observeDetail(id),
        refresh,
        combine(tab, expanded, pulling) { t, e, p -> Triple(t, e, p) },
        network.online,
    ) { data, last, (selected, isExpanded, pull), online ->
        val (phase, failure) = detailPhase(data, last)
        BookDetailUiState(
            phase = phase,
            failure = failure,
            detail = data?.item,
            hasDetail = data?.hasDetail ?: false,
            tab = selected,
            descriptionExpanded = isExpanded,
            banner = if (phase == BookDetailPhase.Content) banner(last, online) else null,
            refreshing = pull,
            nowMs = nowMs(),
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), BookDetailUiState())

    init {
        load(force = false)
        viewModelScope.launch {
            network.online.filter { it }.collect {
                val last = refresh.value
                if (last is DetailRefresh.Offline || last is DetailRefresh.Failed) load(force = false)
            }
        }
    }

    private fun banner(last: DetailRefresh, online: Boolean): BookDetailBanner? = when (last) {
        DetailRefresh.Offline -> if (online) BookDetailBanner(BOOK_BANNER_OFFLINE, SbBannerKind.Offline) else null
        is DetailRefresh.Failed -> BookDetailBanner(BOOK_BANNER_ERROR, SbBannerKind.Error)
        else -> null
    }

    /** Pull to refresh and Try again: ignore the TTL (this also reconciles bookmarks deleted elsewhere). */
    fun refresh() = load(force = true)

    private fun load(force: Boolean) {
        job?.cancel()
        job = viewModelScope.launch {
            if (force) pulling.value = true
            refresh.value = DetailRefresh.Loading
            try {
                val result = books.refreshDetail(id, force)
                // The books repository falls back to the sermon route on a 404 and then knows the sermon; a repository
                // that does not (or a sermon the phone has not seen) is asked once more here.
                if (sermons != null) {
                    var known = sermons.isSermon(id)
                    if (!known && result is RefreshResult.Error && result.status == 404) {
                        known = sermons.refreshDetail(id, force = true).isSuccess && sermons.isSermon(id)
                    }
                    if (known) {
                        sermonRedirect.value = true
                        return@launch
                    }
                }
                refresh.value = when (val r = result) {
                    is RefreshResult.Ok -> DetailRefresh.Idle
                    RefreshResult.Offline -> DetailRefresh.Offline
                    is RefreshResult.Error -> if (r.status == 404) DetailRefresh.NotFound else DetailRefresh.Failed(r.code)
                }
            } finally {
                pulling.value = false
            }
        }
    }

    fun selectTab(value: BookTab) {
        tab.value = value
    }

    fun toggleDescription() {
        expanded.value = !expanded.value
    }

    /** Mark as finished (position = the end) or unfinished (position = the start), through the progress outbox. */
    fun toggleFinished() {
        viewModelScope.launch {
            val detail = books.observeDetail(id).first()?.item ?: return@launch
            val done = detail.progress?.isFinished != true
            try {
                outbox.enqueueProgress(
                    itemId = detail.id,
                    targetType = TargetType.BOOK,
                    positionMs = if (done) detail.durationMs else 0,
                    durationMs = detail.durationMs,
                    isFinished = done,
                )
                events.send(DetailMessage(if (done) "Marked as finished" else "Marked as unfinished"))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                events.send(DetailMessage("Couldn't update. Try again."))
            }
        }
    }

    /**
     * "Mark as not started": position 0 and not finished, through the progress outbox (offline too). That is the same
     * row the server's `DELETE /api/items/:id/progress` leaves, so it reaches other devices through the change feed.
     * Bookmarks stay. When this book is loaded in the player it is paused and rewound first, so neither the pause's
     * own progress write nor a later one puts the old position back.
     */
    fun markNotStarted() {
        viewModelScope.launch {
            val detail = books.observeDetail(id).first()?.item ?: return@launch
            try {
                if (player.state.value.bookId == detail.id) {
                    player.pause()
                    player.seekTo(0)
                    delay(settleMs)
                }
                outbox.enqueueProgress(
                    itemId = detail.id,
                    targetType = TargetType.BOOK,
                    positionMs = 0,
                    durationMs = detail.durationMs,
                    isFinished = false,
                )
                events.send(DetailMessage("Marked as not started"))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                events.send(DetailMessage("Couldn't update. Try again."))
            }
        }
    }

    fun deleteBookmark(bookmark: Bookmark) {
        viewModelScope.launch {
            try {
                outbox.enqueueBookmarkDelete(bookmark.id)
                events.send(DetailMessage("Bookmark deleted", undo = bookmark))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                events.send(DetailMessage("Couldn't delete the bookmark. Try again."))
            }
        }
    }

    /** Undo for a delete: the same id and creation time, so it is the same bookmark again. */
    fun undoDelete(bookmark: Bookmark) {
        viewModelScope.launch {
            try {
                outbox.enqueueBookmarkUpsert(bookmark.itemId, bookmark.positionMs, bookmark.note, bookmark.id, bookmark.createdAt)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                events.send(DetailMessage("Couldn't restore the bookmark."))
            }
        }
    }
}

/** Long enough for the player's pause write to reach the outbox before a reset is queued after it. */
private const val PAUSE_SETTLE_MS = 600L
