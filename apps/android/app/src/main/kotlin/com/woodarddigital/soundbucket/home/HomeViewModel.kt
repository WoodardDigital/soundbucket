package com.woodarddigital.soundbucket.home

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.BooksRepository
import com.woodarddigital.soundbucket.core.data.HomeData
import com.woodarddigital.soundbucket.core.data.LibraryWriter
import com.woodarddigital.soundbucket.core.data.OutboxWriter
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.designsystem.formatAlbumLength
import com.woodarddigital.soundbucket.core.designsystem.formatLeft
import com.woodarddigital.soundbucket.core.designsystem.greeting
import com.woodarddigital.soundbucket.core.designsystem.initialOf
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.EpisodeProgress
import com.woodarddigital.soundbucket.core.model.HomeCard
import com.woodarddigital.soundbucket.core.model.HomeKinds
import com.woodarddigital.soundbucket.core.model.HomeResolvedRow
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.SermonSummary
import com.woodarddigital.soundbucket.core.model.TargetType
import com.woodarddigital.soundbucket.podcasts.episodeMeta
import com.woodarddigital.soundbucket.podcasts.episodeProgressPct
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import dagger.hilt.android.lifecycle.HiltViewModel
import java.util.Calendar
import javax.inject.Inject
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.mapLatest
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** Where "now" comes from, so greeting and relative days are testable. */
fun interface HomeClock {
    fun nowMs(): Long
}

/** The state of the last `refreshHome`. */
sealed interface HomeRefresh {
    data object Loading : HomeRefresh
    data object Idle : HomeRefresh
    data object Offline : HomeRefresh
    data class Failed(val message: String) : HomeRefresh
}

/** The phase in the web's precedence: no libraries, error, scanning, offline and empty, loading, then content. */
fun homePhase(me: MeSnapshot, home: HomeData?, feed: HomeFeed, refresh: HomeRefresh): HomePhase = when {
    me.loaded && me.libraries.isEmpty() -> if (me.hiddenLibraries.isNotEmpty()) HomePhase.AllHidden else HomePhase.NoLibraries
    home == null -> when (refresh) {
        is HomeRefresh.Failed -> HomePhase.Error
        HomeRefresh.Offline -> HomePhase.OfflineEmpty
        else -> HomePhase.Loading
    }
    feed.isBare && me.podcastLibraries.isEmpty() -> HomePhase.Scanning
    else -> HomePhase.Content
}

internal fun homeBanner(refresh: HomeRefresh, deviceOnline: Boolean): HomeBanner? = when (refresh) {
    // The shell already shows its own strip when the phone has no network at all.
    HomeRefresh.Offline -> if (deviceOnline) HomeBanner(HOME_BANNER_OFFLINE, SbBannerKind.Offline) else null
    is HomeRefresh.Failed -> HomeBanner(HOME_BANNER_ERROR, SbBannerKind.Error)
    else -> null
}

internal fun barePercent(positionMs: Long, durationMs: Long, finished: Boolean): Int {
    if (durationMs <= 0) return 0
    if (finished) return 100
    return Math.min(100, Math.round(positionMs.toDouble() / durationMs * 100).toInt())
}

internal fun authorsLine(names: List<String>): String = names.joinToString(", ")

internal suspend fun buildFeed(home: HomeData, chapterNumber: suspend (String, Long) -> Int?, now: Long): HomeFeed {
    val cards = home.continueListening.map { entry ->
        when (entry) {
            is ItemSummary -> {
                val p = entry.progress
                val pos = p?.positionMs ?: 0
                val dur = p?.durationMs?.takeIf { it > 0 } ?: entry.durationMs
                val pct = barePercent(pos, dur, p?.isFinished == true)
                val first = chapterNumber(entry.id, pos)?.let { "Chapter $it" } ?: "$pct%"
                ContinueCard(
                    key = "book:${entry.id}",
                    isEpisode = false,
                    targetId = entry.id,
                    coverId = entry.id,
                    coverHash = entry.coverHash,
                    coverTitle = entry.title,
                    title = entry.title,
                    subtitle = "$first · ${formatLeft(dur - pos)}",
                    percent = pct,
                )
            }
            is SermonSummary -> {
                val p = entry.progress
                val pos = p?.positionMs ?: 0
                val dur = p?.durationMs?.takeIf { it > 0 } ?: entry.durationMs ?: 0
                // A sermon has no chapters: its line starts with the preacher.
                val lead = entry.preacher?.name?.takeIf { it.isNotBlank() } ?: "Sermon"
                ContinueCard(
                    key = "book:${entry.id}",
                    isEpisode = false,
                    targetId = entry.id,
                    coverId = entry.id,
                    coverHash = entry.coverKey,
                    coverTitle = entry.title,
                    title = entry.title,
                    subtitle = "$lead · ${formatLeft(dur - pos)}",
                    percent = barePercent(pos, dur, p?.played == true),
                    isSermon = true,
                )
            }
            is EpisodeSummary -> {
                val p = entry.progress
                val left = if (p != null && p.durationMs > 0) maxOf(0L, p.durationMs - p.positionMs) else entry.durationMs ?: 0
                ContinueCard(
                    key = "episode:${entry.id}",
                    isEpisode = true,
                    targetId = entry.podcastId,
                    coverId = entry.podcastId,
                    coverHash = entry.coverHash,
                    coverTitle = entry.podcastTitle,
                    title = entry.title,
                    subtitle = if (left > 0) "${entry.podcastTitle} · ${formatAlbumLength(left)} left" else entry.podcastTitle,
                    percent = episodeProgressPct(entry),
                )
            }
        }
    }
    val recent = home.recentlyAdded.map { entry ->
        when (entry) {
            is ItemSummary -> RecentCard(
                "book:${entry.id}", true, entry.id, entry.title,
                "Audiobook · ${authorsLine(entry.authors.map { it.name })}", entry.coverHash,
            )
            is AlbumSummary -> RecentCard(
                "album:${entry.id}", false, entry.id, entry.title, "Album · ${entry.albumArtist.name}", entry.coverHash,
            )
        }
    }
    val episodes = home.newEpisodes.map {
        EpisodeRowUi(it.id, it.podcastId, it.title, episodeMeta(it, withShow = true, now = now), it.coverHash, it.podcastTitle)
    }
    val tiles = home.shortcuts.map { TileUi("${it.kind}:${it.id}", it.kind, it.id, it.title, it.coverHash, it.coverAlbumId) }
    return HomeFeed(cards, episodes, recent, tiles, home.rows?.map { buildRow(it, chapterNumber, now) })
}

/** The card of a customized row as an episode, for the row and meta text the fixed lists already draw. */
private fun HomeCard.asEpisode(): EpisodeSummary? {
    val episodeId = id ?: return null
    return EpisodeSummary(
        id = episodeId,
        podcastId = podcastId ?: episodeId,
        podcastTitle = podcastTitle.orEmpty(),
        libraryId = libraryId.orEmpty(),
        title = title,
        pubDate = pubDate ?: 0,
        durationMs = durationMs,
        coverHash = coverHash,
        progress = progress?.let { EpisodeProgress(it.positionMsOrZero, it.durationMsOrZero, it.isFinished, it.updatedAt) },
    )
}

/** One resolved row as the pieces the existing sections draw. A card this app cannot draw is left out. */
internal suspend fun buildRow(row: HomeResolvedRow, chapterNumber: suspend (String, Long) -> Int?, now: Long): HomeRowUi {
    val base = HomeRowUi(row.id, row.kind, row.title.ifBlank { HomeKinds.defaultTitle(row.kind) })
    return when (row.kind) {
        HomeKinds.SHORTCUTS -> base.copy(
            tiles = row.items.mapNotNull { c ->
                val target = c.target() ?: return@mapNotNull null
                TileUi("${c.type}:${c.id ?: c.view}", c.type, c.id.orEmpty(), c.title, c.coverHash, c.coverAlbumId, target)
            },
        )
        HomeKinds.CONTINUE, HomeKinds.CONTINUE_BOOKS, HomeKinds.CONTINUE_PODCASTS -> base.copy(
            continueCards = row.items.mapNotNull { c ->
                val id = c.id ?: return@mapNotNull null
                val p = c.progress
                when (c.type) {
                    "book" -> {
                        val pos = p?.positionMsOrZero ?: 0
                        val dur = p?.durationMsOrZero?.takeIf { it > 0 } ?: c.durationMs ?: 0
                        val pct = barePercent(pos, dur, p?.done == true)
                        val first = chapterNumber(id, pos)?.let { "Chapter $it" } ?: "$pct%"
                        ContinueCard("book:$id", false, id, id, c.coverHash, c.title, c.title, "$first · ${formatLeft(dur - pos)}", pct)
                    }
                    "episode" -> {
                        val e = c.asEpisode() ?: return@mapNotNull null
                        val left = if (p != null && p.durationMsOrZero > 0) maxOf(0L, p.durationMsOrZero - p.positionMsOrZero) else c.durationMs ?: 0
                        val show = c.podcastTitle.orEmpty()
                        ContinueCard(
                            "episode:$id", true, e.podcastId, e.podcastId, c.coverHash, show.ifBlank { c.title }, c.title,
                            if (left > 0) "$show · ${formatAlbumLength(left)} left" else show, episodeProgressPct(e),
                        )
                    }
                    "sermon" -> {
                        val pos = p?.positionMsOrZero ?: 0
                        val dur = p?.durationMsOrZero?.takeIf { it > 0 } ?: c.durationMs ?: 0
                        val pct = barePercent(pos, dur, p?.done == true)
                        val lead = c.subtitle?.takeIf { it.isNotBlank() } ?: "Sermon"
                        ContinueCard("book:$id", false, id, id, c.coverHash, c.title, c.title, "$lead · ${formatLeft(dur - pos)}", pct, isSermon = true)
                    }
                    else -> null
                }
            },
        )
        HomeKinds.NEW_EPISODES -> base.copy(
            episodes = row.items.mapNotNull { c ->
                val e = c.asEpisode() ?: return@mapNotNull null
                if (c.type != "episode") return@mapNotNull null
                EpisodeRowUi(e.id, e.podcastId, e.title, episodeMeta(e, withShow = true, now = now), e.coverHash, e.podcastTitle)
            },
        )
        HomeKinds.RECENTLY_ADDED -> base.copy(
            recent = row.items.mapNotNull { c ->
                val id = c.id ?: return@mapNotNull null
                when (c.type) {
                    "book" -> RecentCard("book:$id", true, id, c.title, listOfNotNull("Audiobook", c.subtitle?.takeIf { it.isNotBlank() }).joinToString(" · "), c.coverHash)
                    "album" -> RecentCard("album:$id", false, id, c.title, listOfNotNull("Album", c.subtitle?.takeIf { it.isNotBlank() }).joinToString(" · "), c.coverHash)
                    else -> null
                }
            },
        )
        HomeKinds.PINNED -> base.copy(
            pins = row.items.mapNotNull { c ->
                val target = c.target() ?: return@mapNotNull null
                PinCardUi(
                    "${c.type}:${c.id ?: c.view}", c.type, c.title, c.subtitle?.takeIf { it.isNotBlank() },
                    c.coverId ?: c.id ?: c.title, c.coverHash, c.coverAlbumId, target,
                )
            },
        )
        else -> base
    }
}

/**
 * Home: the account (chips, avatar), the cached `GET /api/home` with live progress, and what the last refresh said.
 * Opening refreshes `/api/me` and home (both TTL-aware); pull to refresh and Try again force them.
 */
@HiltViewModel
class HomeViewModel internal constructor(
    private val me: MeRepository,
    private val books: BooksRepository,
    network: NetworkMonitor,
    private val writer: LibraryWriter,
    private val outbox: OutboxWriter,
    private val clock: HomeClock,
) : ViewModel() {
    @Inject constructor(
        me: MeRepository,
        books: BooksRepository,
        network: NetworkMonitor,
        writer: LibraryWriter,
        outbox: OutboxWriter,
    ) : this(me, books, network, writer, outbox, HomeClock { System.currentTimeMillis() })

    private val events = Channel<HomeMessage>(Channel.BUFFERED)

    /** Snackbar messages, each delivered once. */
    val messages: Flow<HomeMessage> = events.receiveAsFlow()

    /** The last home drawn, to find an episode's progress for Mark as played and its Undo. */
    @Volatile private var lastHome: HomeData? = null

    private val refresh = MutableStateFlow<HomeRefresh>(HomeRefresh.Loading)
    private val pulling = MutableStateFlow(false)
    private val chosen = MutableStateFlow<HomeFilter?>(null)
    private var job: Job? = null

    @OptIn(ExperimentalCoroutinesApi::class)
    private val feed: Flow<Pair<HomeData?, HomeFeed>> = books.observeHome().mapLatest { home ->
        lastHome = home
        home to (home?.let { buildFeed(it, books::chapterNumber, clock.nowMs()) } ?: HomeFeed())
    }

    val state: StateFlow<HomeUiState> = combine(
        me.snapshot,
        feed,
        refresh,
        pulling,
        combine(chosen, network.online) { c, online -> c to online },
    ) { snapshot, (home, built), last, isPulling, (choice, online) ->
        val name = snapshot.user?.let { it.displayName?.takeIf(String::isNotBlank) ?: it.username }
        HomeUiState(
            greeting = greeting(hourOf(clock.nowMs())),
            initial = initialOf(name),
            phase = homePhase(snapshot, home, built, last),
            filter = resolveFilter(snapshot, choice),
            offered = offeredFilters(snapshot),
            showChips = showsFilterChips(snapshot),
            feed = built,
            banner = if (home != null) homeBanner(last, online) else null,
            refreshing = isPulling,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), HomeUiState(greeting = greeting(hourOf(clock.nowMs()))))

    init {
        refresh(force = false)
        // Coming back online after a failed load: fetch again (the web does the same).
        viewModelScope.launch {
            var wasOnline: Boolean? = null
            network.online.collect { online ->
                val regained = online && wasOnline == false
                wasOnline = online
                val last = refresh.value
                if (regained && (last is HomeRefresh.Offline || last is HomeRefresh.Failed)) refresh(force = false)
            }
        }
    }

    /**
     * Marks podcast episodes played (which takes them off Continue listening and New episodes) or unplayed (back to the
     * start). Saved on the phone and synced like any progress, so it works offline. Undo puts each one's progress back.
     */
    fun markPlayed(episodeIds: List<String>, played: Boolean) {
        val home = lastHome ?: return
        val inRows = home.rows.orEmpty().asSequence().flatMap { it.items }.filter { it.type == "episode" }.mapNotNull { it.asEpisode() }
        val known = (home.continueListening.asSequence().filterIsInstance<EpisodeSummary>() + home.newEpisodes.asSequence() + inRows)
            .associateBy { it.id }
        val before = episodeIds.distinct().mapNotNull { known[it] }.map { e ->
            val p = e.progress
            val duration = (p?.durationMs?.takeIf { it > 0 } ?: e.durationMs ?: 0L).coerceAtLeast(1L)
            EpisodeBefore(e.id, p?.positionMs ?: 0L, duration, p?.isFinished == true)
        }
        if (before.isEmpty()) return
        viewModelScope.launch {
            before.forEach {
                outbox.enqueueProgress(
                    it.episodeId, TargetType.EPISODE,
                    positionMs = if (played) it.durationMs else 0L, durationMs = it.durationMs, isFinished = played,
                )
            }
            events.send(HomeMessage(homeMarkedText(before.size, played), HomeUndo.Restore(before)))
        }
    }

    /** Takes episodes off Home without marking them played. */
    fun removeFromHome(episodeIds: List<String>) = hide(episodeIds.distinct(), homeRemovedText(episodeIds.distinct().size))

    /** Takes every episode in New episodes off Home (with customized rows: those of every New episodes row). */
    fun clearNewEpisodes() {
        val feed = state.value.feed
        val ids = feed.rows?.filter { it.kind == HomeKinds.NEW_EPISODES }?.flatMap { r -> r.episodes.map { it.key } } ?: feed.newEpisodes.map { it.key }
        hide(ids.distinct(), HOME_CLEARED)
    }

    /** Takes these episodes (the ones in one New episodes row) off Home, with the same message as Clear. */
    fun clearEpisodes(ids: List<String>) = hide(ids.distinct(), HOME_CLEARED)

    private fun hide(ids: List<String>, text: String) {
        if (ids.isEmpty()) return
        viewModelScope.launch {
            writer.setHomeEpisodesHidden(ids, hidden = true)
            events.send(HomeMessage(text, HomeUndo.Unhide(ids)))
        }
    }

    fun undo(undo: HomeUndo) {
        viewModelScope.launch {
            when (undo) {
                is HomeUndo.Restore -> undo.before.forEach {
                    outbox.enqueueProgress(it.episodeId, TargetType.EPISODE, positionMs = it.positionMs, durationMs = it.durationMs, isFinished = it.finished)
                }
                is HomeUndo.Unhide -> writer.setHomeEpisodesHidden(undo.episodeIds, hidden = false)
            }
        }
    }

    fun selectFilter(filter: HomeFilter) {
        chosen.value = filter
    }

    /** Pull to refresh and Try again pass `force = true`. */
    fun refresh(force: Boolean) {
        if (job?.isActive == true && !force) return
        job?.cancel()
        job = viewModelScope.launch {
            if (force) pulling.value = true
            if (force) refresh.value = HomeRefresh.Loading
            try {
                val result = coroutineScope {
                    launch { me.refresh(force) }
                    books.refreshHome(force)
                }
                refresh.value = when (result) {
                    is RefreshResult.Ok -> HomeRefresh.Idle
                    RefreshResult.Offline -> HomeRefresh.Offline
                    is RefreshResult.Error -> HomeRefresh.Failed(HOME_ERROR)
                }
            } finally {
                pulling.value = false
            }
        }
    }

    private fun hourOf(nowMs: Long): Int = Calendar.getInstance().apply { timeInMillis = nowMs }.get(Calendar.HOUR_OF_DAY)
}
