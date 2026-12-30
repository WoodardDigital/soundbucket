package com.woodarddigital.soundbucket.home

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.platform.testTag
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.core.designsystem.LocalSbLoadCovers
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbChip
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbErrorState
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbMenuItem
import com.woodarddigital.soundbucket.core.designsystem.SbMenuSheet
import com.woodarddigital.soundbucket.core.designsystem.SbProgressBar
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSectionHeader
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.SbTopBarAction
import com.woodarddigital.soundbucket.core.designsystem.SbWidthClass
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.gridColumns
import com.woodarddigital.soundbucket.core.designsystem.rememberSbWidthClass
import com.woodarddigital.soundbucket.core.model.HomeKinds
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.player.LocalPlayerUi
import com.woodarddigital.soundbucket.podcasts.EpisodeSelectionBar
import com.woodarddigital.soundbucket.podcasts.EpisodeSelectionText
import com.woodarddigital.soundbucket.podcasts.SelectMark
import com.woodarddigital.soundbucket.podcasts.rememberEpisodeSelection
import com.woodarddigital.soundbucket.podcasts.toggle

/** Test tags on Home, for UI tests. */
object HomeTags {
    const val Chips = "home_chips"
    const val Tiles = "home_tiles"
    const val Continue = "home_continue"
    const val NewEpisodes = "home_new_episodes"
    const val Recent = "home_recent"
    const val Pinned = "home_pinned"
    const val Customize = "home_customize"
}

/** Everything a tap on Home can do. The screenshot tests use [None]. */
data class HomeActions(
    val onSearch: () -> Unit = {},
    val onAccount: () -> Unit = {},
    val onFilter: (HomeFilter) -> Unit = {},
    val onRefresh: () -> Unit = {},
    val onRetry: () -> Unit = {},
    val onPlayContinue: (ContinueCard) -> Unit = {},
    val onPlayEpisode: (EpisodeRowUi) -> Unit = {},
    val onContinue: (ContinueCard) -> Unit = {},
    val onRecent: (RecentCard) -> Unit = {},
    val onTile: (TileUi) -> Unit = {},
    val onRecentlyAdded: () -> Unit = {},
    val onEpisode: (EpisodeRowUi) -> Unit = {},
    /** Episode actions from a row's More menu or a selection; ids are episode ids. */
    val onMarkPlayed: (ids: List<String>, played: Boolean) -> Unit = { _, _ -> },
    val onRemoveFromHome: (List<String>) -> Unit = {},
    val onClearNewEpisodes: () -> Unit = {},
    /** The Clear action of one New episodes row of a customized Home; ids are episode ids. */
    val onClearRow: (List<String>) -> Unit = {},
    /** A tap on a card of a customized row. */
    val onTarget: (HomeTarget) -> Unit = {},
    /** The pencil: opens the Customize editor. */
    val onCustomize: () -> Unit = {},
) {
    companion object {
        val None = HomeActions()
    }
}

/** The Home tab: state from [HomeViewModel], navigation from the destination. */
@Composable
fun HomeScreen(
    onSearch: () -> Unit,
    onAccount: () -> Unit,
    onBook: (String) -> Unit,
    onSermon: (String) -> Unit,
    onPodcast: (String) -> Unit,
    onAlbum: (String) -> Unit,
    onPlaylist: (String) -> Unit,
    onLiked: () -> Unit,
    onMusic: () -> Unit,
    onTarget: (HomeTarget) -> Unit,
    onCustomize: () -> Unit,
    vm: HomeViewModel = hiltViewModel(),
) {
    val state by vm.state.collectAsStateWithLifecycle()
    val player = LocalPlayerUi.current
    val snackbar = rememberScreenSnackbar()
    LaunchedEffect(vm) {
        vm.messages.collect { message ->
            snackbar.host.currentSnackbarData?.dismiss()
            val result = snackbar.host.showSnackbar(message.text, actionLabel = if (message.undo != null) "Undo" else null)
            if (result == SnackbarResult.ActionPerformed && message.undo != null) vm.undo(message.undo)
        }
    }
    val actions = HomeActions(
        onSearch = onSearch,
        onAccount = onAccount,
        onFilter = vm::selectFilter,
        onRefresh = { vm.refresh(force = true) },
        onRetry = { vm.refresh(force = true) },
        onPlayContinue = {
            if (it.isEpisode) player.playEpisode(it.key.removePrefix("episode:")) else player.playBook(it.targetId)
        },
        onPlayEpisode = { player.playEpisode(it.key) },
        onContinue = { if (it.isEpisode) onPodcast(it.targetId) else if (it.isSermon) onSermon(it.targetId) else onBook(it.targetId) },
        onRecent = { if (it.isBook) onBook(it.id) else onAlbum(it.id) },
        onTile = {
            when (it.kind) {
                "book" -> onBook(it.id)
                // Unknown kinds (a newer server) simply do nothing.
                "sermon" -> onSermon(it.id)
                "album" -> onAlbum(it.id)
                "playlist" -> onPlaylist(it.id)
                "liked" -> onLiked()
            }
        },
        onRecentlyAdded = onMusic,
        onEpisode = { onPodcast(it.podcastId) },
        onMarkPlayed = vm::markPlayed,
        onRemoveFromHome = vm::removeFromHome,
        onClearNewEpisodes = vm::clearNewEpisodes,
        onClearRow = vm::clearEpisodes,
        onTarget = onTarget,
        onCustomize = onCustomize,
    )
    Box(Modifier.fillMaxSize()) {
        HomeContent(state, actions)
        SnackbarHost(snackbar.host, Modifier.align(Alignment.BottomCenter))
    }
}

/** An episode whose More menu is open on Home. */
private data class EpisodeMenu(val id: String, val title: String)

/** The share target for an episode on Home; its length is not in the list data, so the sheet reads it. */
private fun homeEpisodeShareTarget(state: HomeUiState, id: String): com.woodarddigital.soundbucket.shares.ShareTarget? {
    val rows = state.rows?.flatMap { it.episodes } ?: state.newEpisodes
    rows.firstOrNull { it.key == id }?.let {
        return com.woodarddigital.soundbucket.shares.ShareTarget(com.woodarddigital.soundbucket.shares.ShareKind.Episode, id, it.title, it.showTitle, 0, it.podcastId, it.coverHash)
    }
    val cards = state.rows?.flatMap { it.continueCards } ?: state.continueCards
    return cards.firstOrNull { it.episodeId == id }?.let {
        com.woodarddigital.soundbucket.shares.ShareTarget(com.woodarddigital.soundbucket.shares.ShareKind.Episode, id, it.title, it.coverTitle, 0, it.targetId, it.coverHash)
    }
}

/** Home, drawn from [state] alone: no ViewModel, no Hilt. */
@Composable
fun HomeContent(
    state: HomeUiState,
    actions: HomeActions = HomeActions.None,
    modifier: Modifier = Modifier,
    /** Start already selecting these episodes (screenshots). */
    initialSelection: Set<String>? = null,
) {
    SbScreenScaffold(
        title = state.greeting,
        modifier = modifier,
        actions = {
            // Customize needs the server's layout routes, which an older server (one that sends no rows) lacks.
            if (state.feed.rows != null) SbTopBarAction(SbIcon.Edit, "Customize", actions.onCustomize)
            SbTopBarAction(SbIcon.Search, "Search", actions.onSearch)
            HomeAvatar(state.initial, actions.onAccount)
        },
        onRefresh = actions.onRefresh,
        refreshing = state.refreshing,
    ) {
        when (state.phase) {
            HomePhase.Loading -> Scrolling { SbLoading(Modifier.padding(top = 96.dp)) }
            HomePhase.NoLibraries -> Scrolling { SbEmptyState(HOME_NO_LIBRARIES, modifier = Modifier.padding(top = 64.dp)) }
            HomePhase.AllHidden -> Scrolling { SbEmptyState(HOME_ALL_HIDDEN, modifier = Modifier.padding(top = 64.dp)) }
            HomePhase.Scanning -> Scrolling { SbEmptyState(HOME_SCANNING, modifier = Modifier.padding(top = 64.dp)) }
            HomePhase.OfflineEmpty -> Scrolling { SbEmptyState(HOME_OFFLINE_EMPTY, modifier = Modifier.padding(top = 64.dp)) }
            HomePhase.Error -> Scrolling { SbErrorState(HOME_ERROR, actions.onRetry, Modifier.padding(top = 64.dp)) }
            HomePhase.Content -> {
                val selection = rememberEpisodeSelection(initialSelection)
                var menu by remember { mutableStateOf<EpisodeMenu?>(null) }
                val picked = selection.value
                // Only what is on screen under the chip can be picked; a chip change drops the rest.
                val visible = state.selectableEpisodeIds
                BackHandler(enabled = picked != null) { selection.value = null }
                Column(Modifier.fillMaxSize()) {
                    if (picked != null) {
                        val chosen = picked.filter { it in visible }
                        fun done(act: () -> Unit) { act(); selection.value = null }
                        EpisodeSelectionBar(
                            count = chosen.size,
                            total = visible.distinct().size,
                            onClose = { selection.value = null },
                            onSelectAll = { selection.value = visible.toSet() },
                            onPlayed = { done { actions.onMarkPlayed(chosen, true) } },
                            onUnplayed = { done { actions.onMarkPlayed(chosen, false) } },
                            onRemoveFromHome = { done { actions.onRemoveFromHome(chosen) } },
                        )
                    }
                    HomeFeedList(state, actions, selection, onMore = { id, title -> menu = EpisodeMenu(id, title) })
                }
                menu?.let { m ->
                    val shareUi = com.woodarddigital.soundbucket.shares.LocalShareUi.current
                    val sharing = com.woodarddigital.soundbucket.shares.shareEnabled()
                    val shareTarget = homeEpisodeShareTarget(state, m.id)
                    val nfcUi = com.woodarddigital.soundbucket.nfc.LocalNfcUi.current
                    val nfcTarget = homeEpisodeShareTarget(state, m.id)?.let { com.woodarddigital.soundbucket.nfc.NfcTarget(com.woodarddigital.soundbucket.nfc.TagKind.Episode, m.id, it.title, it.subtitle, it.coverId, it.coverHash) }
                    SbMenuSheet(
                        listOfNotNull(
                            SbMenuItem(EpisodeSelectionText.MarkPlayed, SbIcon.Check) { actions.onMarkPlayed(listOf(m.id), true) },
                            SbMenuItem(EpisodeSelectionText.RemoveFromHome, SbIcon.EyeOff) { actions.onRemoveFromHome(listOf(m.id)) },
                            SbMenuItem(EpisodeSelectionText.Select, SbIcon.Check) { selection.value = setOf(m.id) },
                            if (sharing && shareTarget != null) SbMenuItem(com.woodarddigital.soundbucket.shares.ShareActionLabel, SbIcon.Share) { shareUi.open(shareTarget) } else null,
                            if (nfcUi.available && nfcTarget != null) SbMenuItem(com.woodarddigital.soundbucket.nfc.NfcText.ActionLabel, SbIcon.Radio) { nfcUi.open(nfcTarget) } else null,
                        ),
                        onDismiss = { menu = null },
                        title = m.title,
                    )
                }
            }
        }
    }
}

@Composable
private fun Scrolling(content: @Composable () -> Unit) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), horizontalAlignment = Alignment.CenterHorizontally) {
        content()
    }
}

@Composable
private fun HomeAvatar(initial: String, onClick: () -> Unit) {
    val c = SbTheme.colors
    Box(
        Modifier
            .size(48.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = "Account" },
        contentAlignment = Alignment.Center,
    ) {
        Box(Modifier.size(32.dp).clip(CircleShape).background(c.accent), contentAlignment = Alignment.Center) {
            Text(initial, color = c.onAccent, fontSize = 14.sp, fontWeight = FontWeight.Bold)
        }
    }
}

/** What the sections of the feed share: the actions, the selection and the layout choices of this window. */
private class FeedEnv(
    val actions: HomeActions,
    val picked: Set<String>?,
    val selection: MutableState<Set<String>?>,
    val onMore: (id: String, title: String) -> Unit,
    val wide: Boolean,
    val columns: Int,
)

@Composable
private fun HomeFeedList(
    state: HomeUiState,
    actions: HomeActions,
    selection: MutableState<Set<String>?> = mutableStateOf(null),
    onMore: (id: String, title: String) -> Unit = { _, _ -> },
) {
    val width = rememberSbWidthClass()
    val env = FeedEnv(actions, selection.value, selection, onMore, wide = width != SbWidthClass.Compact, columns = gridColumns(width))
    val rows = state.rows
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp)) {
        state.banner?.let { banner -> item(key = "banner") { SbBanner(banner.text, kind = banner.kind) } }

        if (state.showChips) {
            item(key = "chips") {
                LazyRow(
                    Modifier.testTag(HomeTags.Chips).padding(top = 12.dp),
                    contentPadding = PaddingValues(horizontal = SbDimens.screenPadding),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    items(state.offered, key = { it.wire }) { f ->
                        SbChip(f.label, selected = f == state.filter, onClick = { actions.onFilter(f) })
                    }
                }
            }
        }

        if (rows == null) {
            // An older server: today's four sections, in today's order.
            tilesSection(env, "", state.tiles, withRecent = state.showTiles)
            continueSection(env, "", "Continue listening", state.continueCards)
            episodesSection(env, "", "New episodes", state.newEpisodes, actions.onClearNewEpisodes)
            recentSection(env, "", "Recently added", state.recent)
        } else {
            val firstTiles = rows.firstOrNull { it.kind == HomeKinds.SHORTCUTS }?.id
            rows.forEach { row ->
                val prefix = row.id + "/"
                when (row.kind) {
                    HomeKinds.SHORTCUTS -> tilesSection(env, prefix, row.tiles, withRecent = row.id == firstTiles, title = row.title.takeIf { it != HomeKinds.defaultTitle(row.kind) })
                    HomeKinds.CONTINUE, HomeKinds.CONTINUE_BOOKS, HomeKinds.CONTINUE_PODCASTS -> continueSection(env, prefix, row.title, row.continueCards)
                    HomeKinds.NEW_EPISODES -> episodesSection(env, prefix, row.title, row.episodes) { actions.onClearRow(row.episodes.map { it.key }) }
                    HomeKinds.RECENTLY_ADDED -> recentSection(env, prefix, row.title, row.recent)
                    HomeKinds.PINNED -> pinnedSection(env, prefix, row.title, row.pins)
                }
            }
            if (rows.isEmpty() && state.filter == HomeFilter.ALL) {
                item(key = "rows-empty") { SbEmptyState(HOME_ROWS_EMPTY, modifier = Modifier.padding(top = 64.dp)) }
            }
        }
    }
}

/**
 * Shortcut tiles, two or three to a line. The fixed Home puts a "Recently added" tile after them ([withRecent]); a
 * customized one shows it on its first Jump back in row only. A renamed row ([title]) gets a header.
 */
private fun LazyListScope.tilesSection(env: FeedEnv, prefix: String, tiles: List<TileUi>, withRecent: Boolean, title: String? = null) {
    if (tiles.isEmpty()) return
    if (title != null) item(key = prefix + "h-tiles") { Header(title) }
    val perRow = if (env.wide) 3 else 2
    val cells: List<TileUi> = if (withRecent) tiles + TileUi("recent", "recent", "", "Recently added", null) else tiles
    items(cells.chunked(perRow), key = { row -> prefix + "t:" + row.first().key }) { row ->
        Row(
            Modifier.padding(horizontal = SbDimens.screenPadding).padding(top = 8.dp).testTag(HomeTags.Tiles),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            row.forEach { tile ->
                HomeTile(tile, Modifier.weight(1f)) {
                    when {
                        tile.kind == "recent" -> env.actions.onRecentlyAdded()
                        tile.target != null -> env.actions.onTarget(tile.target)
                        else -> env.actions.onTile(tile)
                    }
                }
            }
            repeat(perRow - row.size) { Spacer(Modifier.weight(1f)) }
        }
    }
}

private fun LazyListScope.continueSection(env: FeedEnv, prefix: String, title: String, cards: List<ContinueCard>) {
    if (cards.isEmpty()) return
    val (actions, picked, selection, onMore) = env
    item(key = prefix + "h-continue") { Header(title) }
    if (env.wide) {
        items(cards.chunked(2), key = { row -> prefix + "cw:" + row.first().key }) { row ->
            Row(
                Modifier.padding(horizontal = SbDimens.screenPadding).padding(bottom = 12.dp).testTag(HomeTags.Continue),
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                row.forEach { card -> ContinueWideCard(card, actions, Modifier.weight(1f), picked, selection, onMore) }
                repeat(2 - row.size) { Spacer(Modifier.weight(1f)) }
            }
        }
    } else {
        item(key = prefix + "continue") {
            LazyRow(
                Modifier.testTag(HomeTags.Continue),
                contentPadding = PaddingValues(horizontal = SbDimens.screenPadding),
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                items(cards, key = { it.key }) { card -> ContinueCardView(card, actions, picked, selection, onMore) }
            }
        }
    }
}

private operator fun FeedEnv.component1() = actions
private operator fun FeedEnv.component2() = picked
private operator fun FeedEnv.component3() = selection
private operator fun FeedEnv.component4() = onMore

private fun LazyListScope.episodesSection(env: FeedEnv, prefix: String, title: String, episodes: List<EpisodeRowUi>, onClear: () -> Unit) {
    if (episodes.isEmpty()) return
    val (actions, picked, selection, onMore) = env
    item(key = prefix + "h-new") {
        SbSectionHeader(
            title,
            Modifier.padding(top = 16.dp),
            actionLabel = if (picked == null) HOME_CLEAR else null,
            onAction = onClear,
        )
    }
    items(episodes, key = { prefix + "ne:" + it.key }) { e ->
        NewEpisodeRow(e, actions, picked, onToggle = { selection.toggle(e.key) }, onSelect = { selection.value = setOf(e.key) }, onMore = { onMore(e.key, e.title) })
    }
}

private fun LazyListScope.recentSection(env: FeedEnv, prefix: String, title: String, cards: List<RecentCard>) {
    if (cards.isEmpty()) return
    item(key = prefix + "h-recent") { Header(title) }
    items(cards.chunked(env.columns), key = { row -> prefix + "rc:" + row.first().key }) { row ->
        Row(
            Modifier.padding(horizontal = SbDimens.screenPadding).padding(bottom = 20.dp).testTag(HomeTags.Recent),
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            row.forEach { card -> RecentTile(card, Modifier.weight(1f)) { env.actions.onRecent(card) } }
            repeat(env.columns - row.size) { Spacer(Modifier.weight(1f)) }
        }
    }
}

/** A pinned row: one horizontal strip of covers, in the order the member set. */
private fun LazyListScope.pinnedSection(env: FeedEnv, prefix: String, title: String, pins: List<PinCardUi>) {
    if (pins.isEmpty()) return
    item(key = prefix + "h-pins") { Header(title) }
    item(key = prefix + "pins") {
        LazyRow(
            Modifier.testTag(HomeTags.Pinned),
            contentPadding = PaddingValues(horizontal = SbDimens.screenPadding),
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            items(pins, key = { it.key }) { pin -> PinCard(pin) { env.actions.onTarget(pin.target) } }
        }
    }
}

@Composable
private fun PinCard(pin: PinCardUi, onClick: () -> Unit) {
    val c = SbTheme.colors
    Column(
        Modifier.width(148.dp).clickable(role = Role.Button, onClick = onClick),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        val shape = RoundedCornerShape(SbTheme.shape.coverRadiusDp.dp)
        when (pin.type) {
            "liked" -> Box(
                Modifier.fillMaxWidth().aspectRatio(1f).clip(shape).background(c.accent),
                contentAlignment = Alignment.Center,
            ) { SbIconView(SbIcon.HeartFilled, c.onAccent, size = 48.dp) }
            // A playlist shows its chosen cover album's art; a playlist id is not a cover id.
            "playlist" -> if (pin.coverAlbumId != null && pin.coverHash != null) {
                SbCover(pin.coverAlbumId, pin.coverHash, pin.title, CoverSize.Thumb, Modifier.fillMaxWidth())
            } else {
                CompositionLocalProvider(LocalSbLoadCovers provides false) {
                    SbCover(pin.coverId, null, pin.title, CoverSize.Thumb, Modifier.fillMaxWidth())
                }
            }
            "view" -> Box(
                Modifier.fillMaxWidth().aspectRatio(1f).clip(shape).background(c.chip),
                contentAlignment = Alignment.Center,
            ) { SbIconView(SbIcon.Library, c.accentText, size = 40.dp) }
            else -> SbCover(pin.coverId, pin.coverHash, pin.title, CoverSize.Thumb, Modifier.fillMaxWidth())
        }
        Text(pin.title, color = c.text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        pin.subtitle?.let { Text(it, color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis) }
    }
}

@Composable
private fun Header(title: String) {
    SbSectionHeader(title, Modifier.padding(top = 16.dp))
}

@Composable
private fun HomeTile(tile: TileUi, modifier: Modifier, onClick: () -> Unit) {
    val c = SbTheme.colors
    val shape = RoundedCornerShape(6.dp)
    Row(
        modifier
            .height(56.dp)
            .clip(shape)
            .background(c.surface2, shape)
            .clickable(role = Role.Button, onClick = onClick),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(Modifier.size(56.dp), contentAlignment = Alignment.Center) {
            when (tile.kind) {
                "recent" -> Box(Modifier.fillMaxSize().background(c.chip), contentAlignment = Alignment.Center) {
                    Text("New", color = c.accentText, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                }
                "liked" -> Box(Modifier.fillMaxSize().background(c.accent), contentAlignment = Alignment.Center) {
                    SbIconView(SbIcon.HeartFilled, c.onAccent, size = 24.dp)
                }
                // A playlist shows its chosen cover album's art. A playlist id is not a cover id, so without one
                // draw its typographic tile without asking the server.
                "playlist" -> if (tile.coverAlbumId != null && tile.coverHash != null) {
                    SbCover(tile.coverAlbumId, tile.coverHash, tile.title, CoverSize.Thumb, Modifier.fillMaxSize(), RoundedCornerShape(0.dp))
                } else {
                    CompositionLocalProvider(LocalSbLoadCovers provides false) {
                        SbCover(tile.id, null, tile.title, CoverSize.Thumb, Modifier.fillMaxSize(), RoundedCornerShape(0.dp))
                    }
                }
                else -> SbCover(tile.id, tile.coverHash, tile.title, CoverSize.Thumb, Modifier.fillMaxSize(), RoundedCornerShape(0.dp))
            }
        }
        Text(
            tile.title,
            color = c.text,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f).padding(end = 8.dp),
        )
    }
}

@Composable
private fun ContinueCardView(
    card: ContinueCard,
    actions: HomeActions,
    picked: Set<String>?,
    selection: MutableState<Set<String>?>,
    onMore: (id: String, title: String) -> Unit,
) {
    val c = SbTheme.colors
    val episodeId = card.episodeId
    Box(Modifier.width(148.dp)) {
        Column(
            Modifier.fillMaxWidth().continueClick(card, actions, picked, selection),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Box {
                SbCover(card.coverId, card.coverHash, card.coverTitle, CoverSize.Thumb, Modifier.fillMaxWidth())
                SbProgressBar(card.percent / 100f, Modifier.align(Alignment.BottomCenter), height = 4.dp)
                if (picked != null && episodeId != null) SelectMark(episodeId in picked, Modifier.align(Alignment.TopStart).padding(8.dp))
                if (picked == null && episodeId != null) CardMore(card.title, Modifier.align(Alignment.TopEnd)) { onMore(episodeId, card.title) }
            }
            Text(card.title, color = c.text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(card.subtitle, color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (picked == null) PlayDisc(card.title, { actions.onPlayContinue(card) }, Modifier.align(Alignment.TopEnd).padding(top = 92.dp, end = 8.dp))
    }
}

/**
 * A Continue card's tap: opens it normally; while selecting, picks an episode (books can't be picked). Long-press on an
 * episode starts selecting with it.
 */
@OptIn(ExperimentalFoundationApi::class)
private fun Modifier.continueClick(card: ContinueCard, actions: HomeActions, picked: Set<String>?, selection: MutableState<Set<String>?>): Modifier {
    val episodeId = card.episodeId
    return when {
        picked != null -> if (episodeId != null) clickable(role = Role.Checkbox) { selection.toggle(episodeId) } else this
        episodeId != null -> combinedClickable(
            role = Role.Button,
            onLongClickLabel = EpisodeSelectionText.Select,
            onClick = { actions.onContinue(card) },
            onLongClick = { selection.value = setOf(episodeId) },
        )
        else -> clickable(role = Role.Button) { actions.onContinue(card) }
    }
}

@Composable
private fun ContinueWideCard(
    card: ContinueCard,
    actions: HomeActions,
    modifier: Modifier,
    picked: Set<String>?,
    selection: MutableState<Set<String>?>,
    onMore: (id: String, title: String) -> Unit,
) {
    val c = SbTheme.colors
    val shape = RoundedCornerShape(SbTheme.shape.cardRadiusDp.coerceAtLeast(2).dp)
    Box(modifier.background(c.surface2, shape).clip(shape)) {
        Row(
            Modifier.fillMaxWidth().continueClick(card, actions, picked, selection).padding(10.dp).padding(end = 60.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Box(Modifier.width(80.dp)) {
                SbCover(card.coverId, card.coverHash, card.coverTitle, CoverSize.Thumb, Modifier.fillMaxWidth())
                SbProgressBar(card.percent / 100f, Modifier.align(Alignment.BottomCenter), height = 4.dp)
                card.episodeId?.let { id ->
                    if (picked != null) SelectMark(id in picked, Modifier.align(Alignment.TopStart).padding(6.dp))
                    else CardMore(card.title, Modifier.align(Alignment.TopEnd)) { onMore(id, card.title) }
                }
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(card.title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(card.subtitle, color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        if (picked == null) PlayDisc(card.title, { actions.onPlayContinue(card) }, Modifier.align(Alignment.CenterEnd).padding(end = 12.dp))
    }
}

/** More on an episode's Continue card: a dark disc over the cover's corner, with a 44 dp target. */
@Composable
private fun CardMore(title: String, modifier: Modifier, onClick: () -> Unit) {
    Box(
        modifier
            .size(44.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = "More options for $title" },
        contentAlignment = Alignment.Center,
    ) {
        Box(Modifier.size(28.dp).clip(CircleShape).background(androidx.compose.ui.graphics.Color(0x99000000)), contentAlignment = Alignment.Center) {
            SbIconView(SbIcon.More, androidx.compose.ui.graphics.Color.White, size = 18.dp)
        }
    }
}

/** The round accent play button on a Continue card. */
@Composable
private fun PlayDisc(title: String, onClick: () -> Unit, modifier: Modifier) {
    val c = SbTheme.colors
    Box(
        modifier
            .size(48.dp)
            .clip(CircleShape)
            .background(c.accent, CircleShape)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = "Play $title" },
        contentAlignment = Alignment.Center,
    ) { SbIconView(SbIcon.Play, c.onAccent, size = 20.dp) }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun NewEpisodeRow(
    e: EpisodeRowUi,
    actions: HomeActions,
    picked: Set<String>?,
    onToggle: () -> Unit,
    onSelect: () -> Unit,
    onMore: () -> Unit,
) {
    val c = SbTheme.colors
    val selecting = picked != null
    Row(
        Modifier
            .fillMaxWidth()
            .then(
                if (selecting) {
                    Modifier.clickable(role = Role.Checkbox, onClick = onToggle)
                } else {
                    Modifier.combinedClickable(
                        role = Role.Button,
                        onLongClickLabel = EpisodeSelectionText.Select,
                        onClick = { actions.onEpisode(e) },
                        onLongClick = onSelect,
                    )
                },
            )
            .padding(start = SbDimens.screenPadding, end = if (selecting) SbDimens.screenPadding else 4.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (picked != null) SelectMark(e.key in picked)
        SbCover(e.podcastId, e.coverHash, e.showTitle, CoverSize.Thumb, Modifier.size(52.dp), RoundedCornerShape(6.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(e.title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(e.meta, color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (!selecting) {
            Box(
                Modifier
                    .size(44.dp)
                    .clickable(role = Role.Button) { actions.onPlayEpisode(e) }
                    .semantics { contentDescription = "Play ${e.title}" },
                contentAlignment = Alignment.Center,
            ) {
                Box(Modifier.size(36.dp).clip(CircleShape).background(c.text), contentAlignment = Alignment.Center) {
                    SbIconView(SbIcon.Play, c.bg, size = 16.dp)
                }
            }
            Box(
                Modifier.size(44.dp).clickable(role = Role.Button, onClick = onMore).semantics { contentDescription = "More options for ${e.title}" },
                contentAlignment = Alignment.Center,
            ) { SbIconView(SbIcon.More, c.muted, size = 20.dp) }
        }
    }
}

@Composable
private fun RecentTile(card: RecentCard, modifier: Modifier, onClick: () -> Unit) {
    val c = SbTheme.colors
    Column(modifier.clickable(role = Role.Button, onClick = onClick), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        SbCover(card.id, card.coverHash, card.title, CoverSize.Thumb, Modifier.fillMaxWidth())
        Text(card.title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(card.subtitle, color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}
