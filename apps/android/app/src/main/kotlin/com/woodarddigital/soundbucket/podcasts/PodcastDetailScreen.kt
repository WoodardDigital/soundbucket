package com.woodarddigital.soundbucket.podcasts

import androidx.compose.runtime.MutableState
import androidx.activity.compose.BackHandler
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleKind
import com.woodarddigital.soundbucket.downloads.AutoRuleCard
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import com.woodarddigital.soundbucket.player.LocalPlayerUi
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import com.woodarddigital.soundbucket.music.LocalLibraryUi
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.designsystem.SbCard
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbErrorState
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSegmentedTabs
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.coverColors
import com.woodarddigital.soundbucket.core.designsystem.timeAgo
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.PodcastDetail
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.shell.OFFLINE_TEXT

/** Strings of a show's page, shared with the tests. */
object PodcastDetailText {
    const val Title = "Podcast"
    const val NoEpisodes = "No episodes yet."
    const val NoDescription = "No description."
    const val Offline = "You're offline"
    const val StreamHelp = "Keeps nothing in the bucket and plays from the publisher."
    const val PreserveHelp = "Copies episodes into the server's storage so they survive the feed removing them."
}

/** A show's page, wired to its ViewModel. */
@Composable
fun PodcastDetailScreen(onBack: () -> Unit, vm: PodcastDetailViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    LaunchedEffect(vm) { vm.onShown() }
    PodcastDetailContent(
        state = state,
        onBack = onBack,
        onRetry = vm::retry,
        onRefresh = vm::onPullRefresh,
        onSort = vm::setSort,
        onLoadMore = vm::loadMore,
        onOpenEpisode = vm::openEpisode,
        onCloseEpisode = vm::closeEpisode,
    )
}

/**
 * Stateless show page. Subscribe, the More menu, the episodes mode sheet and the episode sheet's pin button write through
 * [LocalLibraryUi] (subscribe and pin save on the phone and sync later); what each person sees is decided by [PodcastGating].
 */
@Composable
fun PodcastDetailContent(
    state: PodcastDetailUiState,
    onBack: () -> Unit,
    onRetry: () -> Unit,
    onRefresh: () -> Unit,
    onSort: (newestFirst: Boolean) -> Unit,
    onLoadMore: () -> Unit,
    onOpenEpisode: (EpisodeSummary) -> Unit,
    onCloseEpisode: () -> Unit,
    modifier: Modifier = Modifier,
    now: Long = System.currentTimeMillis(),
    /** Start already selecting these episodes (screenshots). */
    initialSelection: Set<String>? = null,
) {
    val notice = rememberNotice()
    val player = LocalPlayerUi.current
    val ui = LocalLibraryUi.current
    val account by remember(ui) { ui.account }.collectAsState(MeSnapshot())
    val ready = state as? PodcastDetailUiState.Ready
    var mode by remember { mutableStateOf(false) }
    val selection = rememberEpisodeSelection(initialSelection)
    BackHandler(enabled = selection.value != null) { selection.value = null }
    SbScreenScaffold(
        PodcastDetailText.Title,
        modifier,
        onBack = onBack,
        actions = {
            if (ready != null) ShowMenuButton(ready.show, ready.capabilities, onRemoved = onBack, say = { notice.show(it) })
        },
        onRefresh = if (state is PodcastDetailUiState.Loading) null else onRefresh,
        refreshing = ready?.refreshing == true,
    ) {
        when (state) {
            PodcastDetailUiState.Loading -> SbLoading(Modifier.padding(top = 96.dp))
            is PodcastDetailUiState.NotAvailable -> Scrolling { SbEmptyState(state.message, modifier = Modifier.padding(top = 96.dp)) }
            is PodcastDetailUiState.Error -> Scrolling { SbErrorState(state.message, onRetry, Modifier.padding(top = 96.dp)) }
            PodcastDetailUiState.OfflineUncached -> Scrolling { SbEmptyState(PodcastDetailText.Offline, modifier = Modifier.padding(top = 96.dp)) }
            is PodcastDetailUiState.Ready -> {
                Column(Modifier.fillMaxSize()) {
                    val picked = selection.value
                    if (picked != null) {
                        val loaded = state.episodes.associateBy { it.id }
                        val chosen = picked.filter { it in loaded }
                        fun mark(played: Boolean) {
                            chosen.forEach { id ->
                                val ep = loaded.getValue(id)
                                player.client.markEpisodePlayed(id, ep.durationMs ?: ep.progress?.durationMs ?: 0, played)
                            }
                            notice.show(markedText(chosen.size, played))
                            selection.value = null
                        }
                        EpisodeSelectionBar(
                            count = chosen.size,
                            total = state.episodes.size,
                            onClose = { selection.value = null },
                            onSelectAll = { selection.value = loaded.keys },
                            onPlayed = { mark(true) },
                            onUnplayed = { mark(false) },
                        )
                    }
                    ReadyList(state, onRetry, onSort, onLoadMore, onOpenEpisode, now, selection, onChangeMode = { mode = true }) { notice.show(it) }
                }
                val sheet = state.sheet
                if (sheet != null) {
                    val ep = sheet.episode
                    val canPin = PodcastGating.canPin(state.show, account)
                    val shareUi = com.woodarddigital.soundbucket.shares.LocalShareUi.current
                    val sharing = com.woodarddigital.soundbucket.shares.shareEnabled()
                    val shareDuration = ep.durationMs ?: ep.progress?.durationMs
                    val nfcUi = com.woodarddigital.soundbucket.nfc.LocalNfcUi.current
                    EpisodeSheet(
                        sheet, now, onDismiss = onCloseEpisode,
                        onPlay = { onCloseEpisode(); player.playEpisode(ep.id) },
                        played = isPlayed(ep),
                        onTogglePlayed = { player.client.markEpisodePlayed(ep.id, ep.durationMs ?: ep.progress?.durationMs ?: 0, !isPlayed(ep)); onCloseEpisode() },
                        onShare = if (sharing) {
                            {
                                onCloseEpisode()
                                shareUi.open(
                                    com.woodarddigital.soundbucket.shares.ShareTarget(
                                        com.woodarddigital.soundbucket.shares.ShareKind.Episode, ep.id, ep.title, ep.podcastTitle.ifBlank { state.show.title },
                                        shareDuration ?: 0L, ep.podcastId, ep.coverHash,
                                    ),
                                )
                            }
                        } else null,
                        onNfc = if (nfcUi.available) {
                            {
                                onCloseEpisode()
                                nfcUi.open(
                                    com.woodarddigital.soundbucket.nfc.NfcTarget(
                                        com.woodarddigital.soundbucket.nfc.TagKind.Episode, ep.id, ep.title, ep.podcastTitle.ifBlank { state.show.title }, ep.podcastId, ep.coverHash,
                                    ),
                                )
                            }
                        } else null,
                        pin = if (canPin) {
                            PinAction(
                                pinned = ep.pinned,
                                enabled = ep.pinned || podcastStorageFor(account.libraries.firstOrNull { it.id == state.show.libraryId }, state.capabilities).allowed,
                                note = podcastStorageFor(account.libraries.firstOrNull { it.id == state.show.libraryId }, state.capabilities).let {
                                    when {
                                        !it.allowed -> it.blocked ?: READ_ONLY_TEXT
                                        it.where == PodcastStorageWhere.Drive -> "Pinned episodes are copied to your Google Drive."
                                        else -> "Pinned episodes are copied to the server's storage."
                                    }
                                },
                                onToggle = { ui.write({ setEpisodePinned(ep.id, !ep.pinned) }) },
                            )
                        } else null,
                    )
                }
                if (mode) ModeSheet(state.show, state.capabilities, onDismiss = { mode = false })
            }
        }
        NoticeHost(notice)
    }
}

@Composable
private fun Scrolling(content: @Composable () -> Unit) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) { content() }
}

@Composable
private fun ReadyList(
    state: PodcastDetailUiState.Ready,
    onRetry: () -> Unit,
    onSort: (Boolean) -> Unit,
    onLoadMore: () -> Unit,
    onOpenEpisode: (EpisodeSummary) -> Unit,
    now: Long,
    selection: MutableState<Set<String>?>,
    onChangeMode: () -> Unit,
    notify: (String) -> Unit,
) {
    val picked = selection.value
    val c = SbTheme.colors
    val player = LocalPlayerUi.current
    val youtubeShow = state.show.youtube != null
    LazyColumn(Modifier.fillMaxSize()) {
        when (val b = state.banner) {
            DetailBanner.Offline -> item("banner") { SbBanner(OFFLINE_TEXT, kind = SbBannerKind.Offline) }
            is DetailBanner.Failed -> item("banner") { SbBanner(b.message, kind = SbBannerKind.Error) }
            null -> Unit
        }
        item("hero") { Hero(state.show) }
        item("info") { Info(state.show, now, onRetry, onChangeMode, notify) }
        if (state.show.canDownload) {
            item("auto_rule") {
                AutoRuleCard(AutoRuleKind.PODCAST, state.show.id, state.show.title, Modifier.padding(horizontal = SbDimens.screenPadding, vertical = 12.dp))
            }
        }
        item("episodes_head") {
            Row(
                Modifier.fillMaxWidth().padding(start = SbDimens.screenPadding, end = SbDimens.screenPadding, top = 24.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("Episodes", color = c.text, style = MaterialTheme.typography.titleMedium)
                    if (picked == null && state.episodes.isNotEmpty()) {
                        Box(
                            Modifier.heightIn(min = 44.dp).clickable(role = Role.Button) { selection.value = emptySet() }.testTag("episodes_select"),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(EpisodeSelectionText.Select, color = c.accentText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(horizontal = 12.dp))
                        }
                    }
                }
                SbSegmentedTabs(
                    listOf("Newest", "Oldest"),
                    if (state.newestFirst) 0 else 1,
                    { onSort(it == 0) },
                    Modifier.widthIn(max = 200.dp).testTag("sort_toggle"),
                )
            }
        }
        if (state.episodes.isEmpty()) {
            item("episodes_empty") {
                when (state.episodesPhase) {
                    EpisodesPhase.Loading -> SbLoading()
                    EpisodesPhase.Loaded -> Note(PodcastDetailText.NoEpisodes)
                    EpisodesPhase.Offline -> Note(PodcastDetailText.Offline)
                    EpisodesPhase.Failed -> Note(PodcastDetailViewModel.EPISODES_ERROR)
                }
            }
        } else {
            items(state.episodes, key = { it.id }) { ep ->
                EpisodeShowRow(
                    ep,
                    onPlay = { player.playEpisode(ep.id) },
                    onMore = { onOpenEpisode(ep) },
                    now = now,
                    selected = picked?.let { ep.id in it },
                    onToggle = { selection.toggle(ep.id) },
                    onSelect = { selection.value = setOf(ep.id) },
                    youtube = youtubeShow,
                )
            }
        }
        if (state.hasMore || state.loadingMore) {
            item("more") {
                LaunchedEffect(state.episodes.size) { onLoadMore() }
                SbLoading(Modifier.padding(vertical = 8.dp))
            }
        }
    }
}

@Composable
private fun Note(text: String) {
    Text(text, color = SbTheme.colors.muted, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(horizontal = SbDimens.screenPadding, vertical = 8.dp))
}

/** The coloured band with the show's cover; the colour follows the title like the web's `coverColors`. */
@Composable
private fun Hero(show: PodcastDetail) {
    val c = SbTheme.colors
    val tint = lerp(c.bg, coverColors(show.title).bg, 0.7f)
    Box(Modifier.fillMaxWidth().background(tint).padding(top = 16.dp, bottom = 20.dp), contentAlignment = Alignment.Center) {
        val shape = RoundedCornerShape(6.dp)
        SbCover(show.id, show.coverHash, show.title, CoverSize.Full, Modifier.size(160.dp).shadow(16.dp, shape), shape)
    }
}

@Composable
private fun Info(show: PodcastDetail, now: Long, onRetry: () -> Unit, onChangeMode: () -> Unit, notify: (String) -> Unit) {
    val c = SbTheme.colors
    val ui = LocalLibraryUi.current
    var expanded by rememberSaveable(show.id) { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().padding(horizontal = SbDimens.screenPadding).padding(top = 18.dp)) {
        Text(show.title, color = c.text, style = MaterialTheme.typography.headlineSmall, modifier = Modifier.testTag("show_title"))
        val description = show.description
        if (!description.isNullOrEmpty()) {
            Text(
                description,
                color = c.text2,
                fontSize = 14.sp,
                lineHeight = 22.sp,
                maxLines = if (expanded) Int.MAX_VALUE else 4,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(top = 14.dp),
            )
            if (description.length > 160) {
                Text(
                    if (expanded) "Less" else "More",
                    color = c.accentText,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier
                        .heightIn(min = 44.dp)
                        .clickable(role = Role.Button) { expanded = !expanded }
                        .padding(vertical = 10.dp),
                )
            }
        }
        // Subscribing saves on the phone at once and syncs later, so it works offline; a refusal undoes it with a message.
        FollowChip(show.followed, Modifier.padding(top = 12.dp)) { ui.write({ setFollowed(show.id, !show.followed) }) }
        if (show.canManage) ManagerInfo(show, now, onRetry)
        val libs by remember(ui) { ui.podcastLibraries }.collectAsState(emptyList())
        EpisodesModeCard(show.storageMode, podcastStorageFor(libs.firstOrNull { it.id == show.libraryId }, null), Modifier.padding(top = 18.dp), onChange = if (PodcastGating.canManage(show)) onChangeMode else null)
        ShowSkipSection(show.id, Modifier.padding(top = 18.dp))
    }
}

/** Subscribe / Subscribed. */
@Composable
fun FollowChip(followed: Boolean, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val c = SbTheme.colors
    val shape = RoundedCornerShape(22.dp)
    val base = modifier
        .heightIn(min = 44.dp)
        .then(if (followed) Modifier.border(1.5.dp, c.accent, shape) else Modifier.background(c.accent, shape))
        .clickable(role = Role.Button, onClick = onClick)
        .semantics { selected = followed }
        .padding(horizontal = 20.dp)
    val tint = if (followed) c.accentText else c.onAccent
    Row(base.testTag("follow_chip"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        SbIconView(if (followed) SbIcon.Check else SbIcon.Plus, tint, size = 18.dp)
        Text(if (followed) "Subscribed" else "Subscribe", color = tint, fontSize = 14.sp, fontWeight = FontWeight.Bold)
    }
}

/** What only managers see: when the feed was last read, a full-storage note and the failing-feed banner. */
@Composable
private fun ManagerInfo(show: PodcastDetail, now: Long, onRetry: () -> Unit) {
    val c = SbTheme.colors
    Column(Modifier.padding(top = 10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(
            show.lastPolledAt?.let { "Updated ${timeAgo(it, now)}" } ?: "Not updated yet",
            color = c.muted,
            fontSize = 12.sp,
        )
        val full = show.storageFullCount ?: 0
        if (full > 0) {
            Text(
                "Storage full: $full ${if (full == 1) "episode" else "episodes"} not saved. They still stream.",
                color = c.muted,
                fontSize = 12.sp,
            )
        }
        show.youtube?.takeIf { it.listError != null }?.let { yt ->
            Text(
                "Couldn't list new videos: ${youtubeListErrorText(yt.listError)}",
                color = c.dangerText,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier
                    .fillMaxWidth()
                    .background(c.dangerBg, RoundedCornerShape(8.dp))
                    .border(1.dp, c.dangerBorder, RoundedCornerShape(8.dp))
                    .padding(12.dp)
                    .testTag("youtube_list_error"),
            )
        }
        if ((show.consecutiveFailures ?: 0) > 0) {
            val since = show.lastPolledAt?.let { shortDate(it) } ?: "the last check"
            Row(
                Modifier
                    .fillMaxWidth()
                    .background(c.dangerBg, RoundedCornerShape(8.dp))
                    .border(1.dp, c.dangerBorder, RoundedCornerShape(8.dp))
                    .padding(start = 12.dp, top = 4.dp, bottom = 4.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    "Couldn't update since $since: ${feedErrorReason(show.lastError)}",
                    color = c.dangerText,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f).padding(vertical = 6.dp),
                )
                Box(
                    Modifier.heightIn(min = 44.dp).clickable(role = Role.Button, onClick = onRetry).padding(horizontal = 12.dp),
                    contentAlignment = Alignment.Center,
                ) { Text("Try again", color = c.dangerText, fontSize = 13.sp, fontWeight = FontWeight.Bold) }
            }
        }
    }
}

/** "Episodes: Stream | Saved to storage" with its explanation, and Change for people who manage the feed. */
@Composable
private fun EpisodesModeCard(storageMode: String, storage: PodcastStorage, modifier: Modifier = Modifier, onChange: (() -> Unit)? = null) {
    val c = SbTheme.colors
    val preserve = storageMode == "preserve"
    SbCard(modifier.then(if (onChange != null) Modifier.clickable(role = Role.Button, onClick = onChange).testTag(ShowMenuTags.ChangeMode) else Modifier)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("Episodes: ${if (preserve) storage.savedLabel else "Stream"}", color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                Text(
                    if (preserve) storage.preserveHelp else PodcastDetailText.StreamHelp,
                    color = c.muted,
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                    modifier = Modifier.padding(top = 3.dp),
                )
            }
            // Only the person who manages the feed can change it; everyone else sees the plain card.
            if (onChange != null) {
                Text("Change", color = c.accentText, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(start = 12.dp))
                SbIconView(SbIcon.Chevron, c.accentText, size = 18.dp)
            }
        }
    }
}

/** The episode sheet in its own window. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun EpisodeSheet(
    sheet: EpisodeSheetUi,
    now: Long,
    onDismiss: () -> Unit,
    onPlay: () -> Unit,
    played: Boolean = false,
    onTogglePlayed: (() -> Unit)? = null,
    pin: PinAction? = null,
    onShare: (() -> Unit)? = null,
    onNfc: (() -> Unit)? = null,
) {
    val c = SbTheme.colors
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = c.surface2, contentColor = c.text) {
        EpisodeSheetContent(sheet, now, onPlay, played = played, onTogglePlayed = onTogglePlayed, pin = pin, onShare = onShare, onNfc = onNfc)
    }
}

/** "Keep on server" for library admins: [pinned] is the current state, [enabled] is false while the server cannot store copies. */
class PinAction(val pinned: Boolean, val enabled: Boolean, val note: String, val onToggle: () -> Unit)

/** The inside of the episode sheet: title, meta line, the description and a Play button. */
@Composable
fun EpisodeSheetContent(
    sheet: EpisodeSheetUi,
    now: Long,
    onPlay: () -> Unit,
    modifier: Modifier = Modifier,
    played: Boolean = false,
    onTogglePlayed: (() -> Unit)? = null,
    pin: PinAction? = null,
    /** "Share a clip"; null (sharing off, or no known length) hides it. */
    onShare: (() -> Unit)? = null,
    /** "Write to NFC tag"; null (no NFC on the phone) hides it. */
    onNfc: (() -> Unit)? = null,
) {
    val c = SbTheme.colors
    Column(modifier.fillMaxWidth().padding(horizontal = 20.dp).padding(bottom = 24.dp).testTag("episode_sheet")) {
        Text(sheet.episode.title, color = c.text, style = MaterialTheme.typography.titleMedium)
        Text(episodeMeta(sheet.episode, withShow = true, now = now), color = c.muted, fontSize = 12.sp, modifier = Modifier.padding(top = 4.dp))
        val text = when (sheet.phase) {
            EpisodeSheetUi.Phase.Loading -> if (sheet.description != null) sheet.description else "Loading…"
            EpisodeSheetUi.Phase.Loaded -> sheet.description ?: PodcastDetailText.NoDescription
            EpisodeSheetUi.Phase.Failed -> sheet.description ?: "Couldn't load the description."
        }
        Column(Modifier.padding(top = 12.dp).heightIn(max = 240.dp).verticalScroll(rememberScrollState())) {
            Text(
                text,
                color = if (sheet.phase == EpisodeSheetUi.Phase.Loading && sheet.description == null) c.muted else c.text2,
                fontSize = 14.sp,
                lineHeight = 21.sp,
            )
        }
        sheet.notReady?.let { Text(it, color = c.muted, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 12.dp).testTag("sheet_not_ready")) }
        Box(
            Modifier
                .padding(top = 16.dp)
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .background(c.accent, RoundedCornerShape(24.dp))
                .clickable(role = Role.Button, onClick = onPlay)
                .semantics { contentDescription = "Play" }
                .testTag("sheet_play"),
            contentAlignment = Alignment.Center,
        ) { Text("Play", color = c.onAccent, fontSize = 14.sp, fontWeight = FontWeight.Bold) }
        if (onTogglePlayed != null) {
            Box(
                Modifier
                    .padding(top = 8.dp)
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clickable(role = Role.Button, onClick = onTogglePlayed)
                    .testTag("sheet_toggle_played"),
                contentAlignment = Alignment.Center,
            ) { Text(if (played) "Mark as unplayed" else "Mark as played", color = c.accentText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold) }
        }
        if (onShare != null) {
            Box(
                Modifier
                    .padding(top = 4.dp)
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clickable(role = Role.Button, onClick = onShare)
                    .testTag("sheet_share"),
                contentAlignment = Alignment.Center,
            ) { Text(com.woodarddigital.soundbucket.shares.ShareActionLabel, color = c.accentText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold) }
        }
        if (onNfc != null) {
            Box(
                Modifier
                    .padding(top = 4.dp)
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clickable(role = Role.Button, onClick = onNfc)
                    .testTag("sheet_nfc"),
                contentAlignment = Alignment.Center,
            ) { Text(com.woodarddigital.soundbucket.nfc.NfcText.ActionLabel, color = c.accentText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold) }
        }
        if (pin != null) {
            Box(
                Modifier
                    .padding(top = 4.dp)
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clickable(enabled = pin.enabled, role = Role.Button, onClick = pin.onToggle)
                    .testTag("sheet_pin"),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    if (pin.pinned) "Stop keeping on server" else "Keep on server",
                    color = if (pin.enabled) c.accentText else c.dim, fontSize = 14.sp, fontWeight = FontWeight.SemiBold,
                )
            }
            Text(pin.note, color = c.muted, fontSize = 12.sp, modifier = Modifier.fillMaxWidth())
        }
    }
}
