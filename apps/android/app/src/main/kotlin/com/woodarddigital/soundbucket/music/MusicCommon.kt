package com.woodarddigital.soundbucket.music

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.database.dao.AlbumSort
import com.woodarddigital.soundbucket.core.database.dao.TrackSort
import com.woodarddigital.soundbucket.core.designsystem.CoverRef
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbListRow
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.SbTile
import com.woodarddigital.soundbucket.core.designsystem.ThemeName
import com.woodarddigital.soundbucket.core.designsystem.coverColors
import com.woodarddigital.soundbucket.core.designsystem.formatTrackTime
import com.woodarddigital.soundbucket.core.designsystem.initialOf
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.network.CoverSize
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

/** Test tags used by the music screens' UI tests. */
object MusicTags {
    const val Tabs = "music_tabs"
    const val TryAgain = "music_try_again"
    const val Requests = "music_requests"
}

/** A problem with the last refresh that does not blank the screen: shown as a banner above cached content. */
sealed interface Notice {
    /** The server could not be reached. */
    data object Offline : Notice

    /** The server (or the answer) failed; [message] is user-facing. */
    data class Failed(val message: String) : Notice
}

/** Maps a refresh outcome to a [Notice]; [what] completes "Couldn't load <what>.". */
fun RefreshResult?.toNotice(what: String): Notice? = when (this) {
    null, is RefreshResult.Ok -> null
    RefreshResult.Offline -> Notice.Offline
    is RefreshResult.Error -> Notice.Failed("Couldn't load $what.")
}

/** True for the server's 404 `not_found`. */
fun RefreshResult.Error.isNotFound(): Boolean = status == 404 || code == "not_found"

/** What a detail screen shows: the data when cached, else the reason there is none. */
sealed interface DetailState<out T> {
    data object Loading : DetailState<Nothing>

    /** [notice] explains a failed refresh while the cached [data] stays visible. */
    data class Ready<T>(val data: T, val notice: Notice? = null) : DetailState<T>

    data object NotFound : DetailState<Nothing>

    /** Offline and nothing cached for this screen. */
    data object OfflineUncached : DetailState<Nothing>

    data class Failed(val message: String) : DetailState<Nothing>
}

/**
 * Combines the cached copy and the last refresh outcome. Cached data always wins (a failed refresh becomes a notice);
 * without data the outcome decides: pending is loading, offline and 404 have their own screens, any other error is a
 * retryable failure with [failedMessage].
 */
fun <T> detailState(data: T?, result: RefreshResult?, what: String, failedMessage: String): DetailState<T> {
    if (data != null) {
        val notice = when (result) {
            is RefreshResult.Error -> if (result.isNotFound()) Notice.Failed("No longer on the server.") else result.toNotice(what)
            else -> result.toNotice(what)
        }
        return DetailState.Ready(data, notice)
    }
    return when (result) {
        null -> DetailState.Loading
        is RefreshResult.Ok -> DetailState.NotFound
        RefreshResult.Offline -> DetailState.OfflineUncached
        is RefreshResult.Error -> if (result.isNotFound()) DetailState.NotFound else DetailState.Failed(failedMessage)
    }
}

/** `Artist A, Artist B`, falling back to the album artist. */
fun trackArtists(t: TrackSummary): String =
    t.artists.ifEmpty { listOf(t.albumArtist) }.joinToString(", ") { it.name }

/** The song row subtitle: `artists · album`. */
fun trackSubtitle(t: TrackSummary): String = listOf(trackArtists(t), t.albumTitle).filter { it.isNotBlank() }.joinToString(" · ")

/** `Updated`-style label for the albums sort select. */
fun AlbumSort.label(): String = when (this) {
    AlbumSort.ADDED -> "Recently added"
    AlbumSort.TITLE -> "Title"
    AlbumSort.ARTIST -> "Artist"
    AlbumSort.YEAR -> "Year"
}

fun TrackSort.label(): String = when (this) {
    TrackSort.TITLE -> "Title"
    TrackSort.ARTIST -> "Artist"
    TrackSort.ALBUM -> "Album"
    TrackSort.ADDED -> "Recently added"
}

/** Snackbar plumbing for the "later phase" taps. */
class MusicSnackbar(val host: SnackbarHostState, private val scope: CoroutineScope) {
    fun show(message: String) {
        scope.launch {
            host.currentSnackbarData?.dismiss()
            host.showSnackbar(message)
        }
    }
}

@Composable
fun rememberMusicSnackbar(): MusicSnackbar {
    val host = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    return remember(host, scope) { MusicSnackbar(host, scope) }
}

@Composable
fun MusicSnackbarHost(snackbar: MusicSnackbar, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    SnackbarHost(snackbar.host, modifier) { data ->
        Snackbar(
            data,
            containerColor = c.surface2,
            contentColor = c.text,
            shape = RoundedCornerShape(SbTheme.shape.cardRadiusDp.coerceAtLeast(4).dp),
        )
    }
}

/** A dropdown that looks like a chip: the current label and a chevron. */
@Composable
fun <T> MusicSelect(
    label: String,
    options: List<Pair<T, String>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = SbTheme.colors
    var open by remember { mutableStateOf(false) }
    val current = options.firstOrNull { it.first == selected }?.second.orEmpty()
    Box(modifier) {
        Row(
            Modifier
                .heightIn(min = 40.dp)
                .clip(RoundedCornerShape(50))
                .background(c.chip)
                .clickable(role = Role.Button) { open = true }
                .semantics { contentDescription = "$label: $current" }
                .padding(start = 14.dp, end = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(current, color = c.text2, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
            SbIconView(SbIcon.Down, c.muted, size = 18.dp)
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, containerColor = c.surface2) {
            options.forEach { (value, text) ->
                DropdownMenuItem(
                    text = {
                        Text(
                            text,
                            color = if (value == selected) c.accentText else c.text,
                            fontWeight = if (value == selected) FontWeight.Bold else FontWeight.Normal,
                        )
                    },
                    onClick = {
                        open = false
                        onSelect(value)
                    },
                )
            }
        }
    }
}

/** A round avatar with the first letter of [name], on the colour [coverColors] picks for it. */
@Composable
fun MusicLetterAvatar(name: String, size: androidx.compose.ui.unit.Dp, modifier: Modifier = Modifier) {
    val colors = remember(name) { coverColors(name) }
    Box(
        modifier.size(size).clip(CircleShape).background(colors.bg),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            initialOf(name),
            color = colors.fg,
            fontFamily = FontFamily.Serif,
            fontWeight = FontWeight.SemiBold,
            fontSize = (size.value * 0.42f).sp,
        )
    }
}

/**
 * A playlist's art: the cover of its chosen album when it has one, else a lettered tile (a typographic tile on a colour
 * picked from the name), or the accent heart tile for Liked Songs. Never requests art for the playlist's own id.
 */
@Composable
fun MusicPlaylistArt(
    name: String,
    coverAlbumId: String?,
    coverHash: String?,
    modifier: Modifier = Modifier,
    liked: Boolean = false,
    size: CoverSize = CoverSize.Thumb,
) {
    val c = SbTheme.colors
    val shape = RoundedCornerShape(SbTheme.shape.coverRadiusDp.dp)
    when {
        liked -> Box(
            modifier
                .aspectRatio(1f)
                .clip(shape)
                .background(Brush.linearGradient(listOf(c.accent, androidx.compose.ui.graphics.lerp(c.accent, c.bg, 0.65f)))),
            contentAlignment = Alignment.Center,
        ) { SbIconView(SbIcon.HeartFilled, c.onAccent, size = 48.dp) }
        coverAlbumId != null && !coverHash.isNullOrEmpty() ->
            SbCover(coverAlbumId, coverHash, name, size, modifier, shape)
        else -> {
            val colors = remember(name) { coverColors(name) }
            androidx.compose.foundation.layout.BoxWithConstraints(
                modifier.aspectRatio(1f).clip(shape).background(colors.bg),
            ) {
                val fontSize = (maxWidth.value * 0.12f).coerceIn(8f, 34f).sp
                Box(Modifier.fillMaxSize().padding(maxWidth * 0.08f), contentAlignment = Alignment.BottomStart) {
                    Text(
                        name,
                        color = colors.fg,
                        fontFamily = FontFamily.Serif,
                        fontWeight = FontWeight.SemiBold,
                        fontSize = fontSize,
                        lineHeight = fontSize * 1.1f,
                        overflow = TextOverflow.Clip,
                    )
                }
            }
        }
    }
}

/**
 * One song row: cover thumb, title, `artists · album`, length, a heart and a More button. The heart and the menu work
 * through [LocalLibraryUi] (likes and playlist edits save on the phone and sync later). [liked] overrides the account's
 * liked set (null = read it from there). On a playlist page pass [playlist] for Remove and Move up/down.
 */
@Composable
fun MusicTrackRow(
    track: TrackSummary,
    liked: Boolean?,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    playlist: PlaylistRowActions? = null,
    dragHandle: (@Composable () -> Unit)? = null,
) {
    val c = SbTheme.colors
    val ui = LocalLibraryUi.current
    val likedSet = ui.collectLiked()
    val isLiked = liked ?: (track.id in likedSet)
    var menu by remember { mutableStateOf(false) }
    SbListRow(
        title = track.title,
        modifier = modifier.testTag("track_${track.id}"),
        subtitle = trackSubtitle(track),
        cover = CoverRef(track.albumId, track.coverHash),
        onClick = onClick,
        onLongClick = { menu = true },
        trailing = {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(formatTrackTime(track.durationMs), color = c.muted, fontSize = 12.sp)
                HeartButton(isLiked) { ui.write({ setLiked(listOf(track.id), !isLiked) }) }
                Box(
                    Modifier
                        .size(44.dp)
                        .clickable(role = Role.Button) { menu = true }
                        .semantics { contentDescription = "More options for ${track.title}" },
                    contentAlignment = Alignment.Center,
                ) { SbIconView(SbIcon.More, c.muted, size = 20.dp) }
                dragHandle?.invoke()
            }
        },
    )
    if (menu) TrackMenuSheet(track, onDismiss = { menu = false }, playlist = playlist)
}

/** The heart: filled in the accent colour when liked. A 44 dp target. */
@Composable
fun HeartButton(liked: Boolean, modifier: Modifier = Modifier, size: androidx.compose.ui.unit.Dp = 22.dp, onClick: () -> Unit) {
    val c = SbTheme.colors
    Box(
        modifier
            .size(44.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = if (liked) "Liked" else "Like" },
        contentAlignment = Alignment.Center,
    ) {
        SbIconView(if (liked) SbIcon.HeartFilled else SbIcon.Heart, if (liked) c.accentText else c.muted, size = size)
    }
}

/** An album tile: cover, title and album artist. */
@Composable
fun MusicAlbumCard(album: AlbumSummary, onClick: () -> Unit, modifier: Modifier = Modifier) {
    SbTile(
        title = album.title,
        cover = CoverRef(album.id, album.coverHash),
        modifier = modifier,
        subtitle = album.albumArtist.name,
        onClick = onClick,
    )
}

/** A centred message for a detail screen that has nothing to show: title, optional line, retry and back. */
@Composable
fun MusicMessage(
    title: String,
    modifier: Modifier = Modifier,
    body: String? = null,
    onRetry: (() -> Unit)? = null,
    onBack: (() -> Unit)? = null,
) {
    val c = SbTheme.colors
    Column(
        modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 48.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(title, color = c.text, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
        if (body != null) Text(body, color = c.muted, style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center)
        if (onRetry != null) SbSecondaryButton("Try again", onRetry, Modifier.widthIn220().testTag(MusicTags.TryAgain))
        if (onBack != null) SbSecondaryButton("Go back", onBack, Modifier.widthIn220())
    }
}

private fun Modifier.widthIn220(): Modifier = this.widthIn(max = 220.dp)

/** The non-content states of a detail screen as scrollable messages (so pull to refresh still works). */
@Composable
fun MusicDetailStatus(
    state: DetailState<*>,
    onRetry: () -> Unit,
    onBack: () -> Unit,
    notFound: String,
    offlineBody: String,
    modifier: Modifier = Modifier,
) {
    Column(modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
        when (state) {
            DetailState.Loading -> com.woodarddigital.soundbucket.core.designsystem.SbLoading(Modifier.padding(top = 96.dp))
            DetailState.NotFound -> MusicMessage(notFound, onBack = onBack)
            DetailState.OfflineUncached -> MusicMessage("You're offline", body = offlineBody, onBack = onBack)
            is DetailState.Failed -> MusicMessage(state.message, onRetry = onRetry, onBack = onBack)
            is DetailState.Ready<*> -> Unit
        }
    }
}

/** The banner for a [Notice] above cached content. */
@Composable
fun MusicNoticeBanner(notice: Notice?, modifier: Modifier = Modifier) {
    when (notice) {
        null -> Unit
        Notice.Offline -> com.woodarddigital.soundbucket.shell.OfflineBanner(modifier = modifier)
        is Notice.Failed -> com.woodarddigital.soundbucket.core.designsystem.SbBanner(
            notice.message, modifier, com.woodarddigital.soundbucket.core.designsystem.SbBannerKind.Error,
        )
    }
}

/** Calls [onLoadMore] when the last [threshold] items of a lazy list come into view. */
@Composable
fun LoadMoreEffect(state: LazyListState, enabled: Boolean, onLoadMore: () -> Unit, threshold: Int = 6) {
    val current by rememberUpdatedState(onLoadMore)
    LaunchedEffect(state, enabled) {
        if (!enabled) return@LaunchedEffect
        snapshotFlow {
            val info = state.layoutInfo
            val last = info.visibleItemsInfo.lastOrNull()?.index ?: -1
            info.totalItemsCount > 0 && last >= info.totalItemsCount - 1 - threshold
        }.distinctUntilChanged().collect { near -> if (near) current() }
    }
}

/** Grid version of [LoadMoreEffect]. */
@Composable
fun LoadMoreEffect(state: LazyGridState, enabled: Boolean, onLoadMore: () -> Unit, threshold: Int = 6) {
    val current by rememberUpdatedState(onLoadMore)
    LaunchedEffect(state, enabled) {
        if (!enabled) return@LaunchedEffect
        snapshotFlow {
            val info = state.layoutInfo
            val last = info.visibleItemsInfo.lastOrNull()?.index ?: -1
            info.totalItemsCount > 0 && last >= info.totalItemsCount - 1 - threshold
        }.distinctUntilChanged().collect { near -> if (near) current() }
    }
}

internal val ScreenPadding = SbDimens.screenPadding

/** Theme-aware hero gradient start: the cover colour mixed into the page colour (Modern), none for Classic. */
@Composable
fun heroBrush(title: String): Brush {
    val c = SbTheme.colors
    if (SbTheme.theme == ThemeName.Classic) return Brush.verticalGradient(listOf(c.bg, c.bg))
    val base = coverColors(title).bg
    return Brush.verticalGradient(listOf(androidx.compose.ui.graphics.lerp(c.bg, base, 0.55f), c.bg))
}

/** The hero block of album and playlist screens: a gradient, and [art] at [size] with a shadow. */
@Composable
fun MusicHero(
    gradientTitle: String,
    modifier: Modifier = Modifier,
    size: androidx.compose.ui.unit.Dp = 220.dp,
    art: @Composable (Modifier) -> Unit,
) {
    val shape = RoundedCornerShape(SbTheme.shape.coverRadiusDp.dp)
    Box(
        modifier.fillMaxWidth().background(heroBrush(gradientTitle)).padding(top = 12.dp, bottom = 16.dp),
        contentAlignment = Alignment.Center,
    ) {
        art(Modifier.size(size).heroShadow(shape))
    }
}

private fun Modifier.heroShadow(shape: RoundedCornerShape): Modifier =
    this.shadow(16.dp, shape, clip = false)

/** The round accent Play button of the action rows. Starts playback through the player. */
@Composable
fun MusicPlayButton(description: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
    val c = SbTheme.colors
    Box(
        modifier
            .size(56.dp)
            .clip(CircleShape)
            .background(if (enabled) c.accent else c.chip)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) { SbIconView(SbIcon.Play, if (enabled) c.onAccent else c.dim, size = 26.dp) }
}
