package com.woodarddigital.soundbucket.sermons

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.navigation.toRoute
import com.woodarddigital.soundbucket.books.BookDetailBanner
import com.woodarddigital.soundbucket.books.BookDetailPhase
import com.woodarddigital.soundbucket.books.BookFailure
import com.woodarddigital.soundbucket.books.DetailMessage
import com.woodarddigital.soundbucket.books.DetailRefresh
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.data.SermonDetailData
import com.woodarddigital.soundbucket.core.data.SermonsRepository
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.player.NoopPlayerClient
import com.woodarddigital.soundbucket.core.player.PlayerClient
import com.woodarddigital.soundbucket.nav.SermonDetail as SermonDetailRoute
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
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

data class SermonDetailUiState(
    val phase: BookDetailPhase = BookDetailPhase.Loading,
    val failure: BookFailure? = null,
    val data: SermonDetailData? = null,
    val banner: BookDetailBanner? = null,
    val refreshing: Boolean = false,
)

/** Which screen to show for the cached [data] and the last refresh (the same rules as a book's detail). */
fun sermonPhase(data: SermonDetailData?, refresh: DetailRefresh): Pair<BookDetailPhase, BookFailure?> = when {
    refresh == DetailRefresh.NotFound -> BookDetailPhase.Failure to BookFailure.NotFound
    data == null -> when (refresh) {
        DetailRefresh.Offline -> BookDetailPhase.Failure to BookFailure.Offline
        is DetailRefresh.Failed -> BookDetailPhase.Failure to BookFailure.Error
        else -> BookDetailPhase.Loading to null
    }
    // Only list data is cached and the full record cannot be fetched: playing and downloading need the files.
    !data.hasDetail && refresh == DetailRefresh.Offline -> BookDetailPhase.Failure to BookFailure.Offline
    !data.hasDetail && refresh is DetailRefresh.Failed -> BookDetailPhase.Failure to BookFailure.Error
    else -> BookDetailPhase.Content to null
}

/**
 * Sermon detail: the cached sermon (with live progress) from Room, refreshed on open and on pull. Mark played / unplayed
 * goes through [SermonsRepository.setPlayed], which works offline too.
 */
@HiltViewModel
class SermonDetailViewModel internal constructor(
    private val id: String,
    private val sermons: SermonsRepository,
    network: NetworkMonitor,
    private val player: PlayerClient = NoopPlayerClient,
    /** How long a pause's own progress write gets to land before a reset (tests pass 0). */
    private val settleMs: Long = PAUSE_SETTLE_MS,
) : ViewModel() {
    @Inject constructor(
        savedStateHandle: SavedStateHandle,
        sermons: SermonsRepository,
        network: NetworkMonitor,
        player: PlayerClient,
    ) : this(savedStateHandle.toRoute<SermonDetailRoute>().id, sermons, network, player, PAUSE_SETTLE_MS)

    /** The sermon this screen shows; the player and the downloads are started with it (they know it as a book id). */
    val sermonId: String get() = id

    private val refresh = MutableStateFlow<DetailRefresh>(DetailRefresh.Loading)
    private val pulling = MutableStateFlow(false)
    private var job: Job? = null

    private val events = Channel<DetailMessage>(Channel.BUFFERED)

    /** Snackbar messages, each delivered once. */
    val messages: Flow<DetailMessage> = events.receiveAsFlow()

    val state: StateFlow<SermonDetailUiState> = combine(
        sermons.observeDetail(id),
        refresh,
        pulling,
        network.online,
    ) { data, last, pull, online ->
        val (phase, failure) = sermonPhase(data, last)
        SermonDetailUiState(
            phase = phase,
            failure = failure,
            data = data,
            banner = if (phase == BookDetailPhase.Content) banner(last, online) else null,
            refreshing = pull,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), SermonDetailUiState())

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
        DetailRefresh.Offline -> if (online) BookDetailBanner(SERMON_BANNER_OFFLINE, SbBannerKind.Offline) else null
        is DetailRefresh.Failed -> BookDetailBanner(SERMON_BANNER_ERROR, SbBannerKind.Error)
        else -> null
    }

    /** Pull to refresh and Try again: ignore the TTL. */
    fun refresh() = load(force = true)

    private fun load(force: Boolean) {
        job?.cancel()
        job = viewModelScope.launch {
            if (force) pulling.value = true
            refresh.value = DetailRefresh.Loading
            try {
                refresh.value = when (val r = sermons.refreshDetail(id, force)) {
                    is RefreshResult.Ok -> DetailRefresh.Idle
                    RefreshResult.Offline -> DetailRefresh.Offline
                    is RefreshResult.Error -> if (r.status == 404) DetailRefresh.NotFound else DetailRefresh.Failed(r.code)
                }
            } finally {
                pulling.value = false
            }
        }
    }

    /**
     * Mark played (position at the end) or unplayed (position 0). When the sermon is loaded in the player it is paused
     * and rewound first before marking it unplayed, so neither the pause's own progress write nor a later one puts the
     * old position back.
     */
    fun togglePlayed() {
        viewModelScope.launch {
            val data = state.value.data ?: return@launch
            val played = !sermonPlayed(data.sermon.progress)
            try {
                if (!played && player.state.value.bookId == id) {
                    player.pause()
                    player.seekTo(0)
                    delay(settleMs)
                }
                when (val r = sermons.setPlayed(id, played)) {
                    is RefreshResult.Ok -> events.send(DetailMessage(if (played) "Marked as played" else "Marked as unplayed"))
                    else -> events.send(DetailMessage(if (r is RefreshResult.Offline) "You're offline. Try again." else "Couldn't update. Try again."))
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                events.send(DetailMessage("Couldn't update. Try again."))
            }
        }
    }
}

/** Long enough for the player's pause write to reach the outbox before a reset is queued after it. */
private const val PAUSE_SETTLE_MS = 600L
