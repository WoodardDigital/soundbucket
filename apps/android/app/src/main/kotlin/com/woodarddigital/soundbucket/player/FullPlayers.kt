package com.woodarddigital.soundbucket.player

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import com.woodarddigital.soundbucket.music.collectLiked
import com.woodarddigital.soundbucket.music.LocalLibraryUi
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.coverColors
import com.woodarddigital.soundbucket.core.designsystem.formatDuration
import com.woodarddigital.soundbucket.core.designsystem.formatLeft
import com.woodarddigital.soundbucket.core.designsystem.formatPercent
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.core.player.RecoveryPolicy
import com.woodarddigital.soundbucket.core.player.PlayerClient
import com.woodarddigital.soundbucket.core.player.PlayerState
import com.woodarddigital.soundbucket.core.player.SkipUiState
import com.woodarddigital.soundbucket.core.model.SegmentCategories
import com.woodarddigital.soundbucket.core.player.RepeatChoice
import com.woodarddigital.soundbucket.core.player.SleepMode

/** Full-screen backdrop: a tint of the cover colour fading to the page colour, with the system bars padded. */
@Composable
private fun PlayerBackdrop(title: String, modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    val c = SbTheme.colors
    val tint = coverColors(title).bg
    Column(
        modifier
            .fillMaxSize()
            .background(Brush.verticalGradient(listOf(tint.copy(alpha = if (c.isDark) 0.55f else 0.35f), c.bg), endY = 1500f))
            .statusBarsPadding()
            .navigationBarsPadding()
            .verticalScroll(rememberScrollState()),
        content = content,
    )
}

@Composable
private fun PlayerHeader(centre: String, onCollapse: () -> Unit, trailing: @Composable () -> Unit) {
    val c = SbTheme.colors
    Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp).padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        PlayerIconButton(SbIcon.Down, "Minimise player", onCollapse, size = 44.dp)
        Text(
            centre,
            color = c.text,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            textAlign = TextAlign.Center,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f).padding(horizontal = 8.dp),
        )
        trailing()
    }
}

@Composable
private fun BigCover(state: PlayerState, size: androidx.compose.ui.unit.Dp) {
    Box(Modifier.fillMaxWidth().padding(top = 16.dp), contentAlignment = Alignment.Center) {
        SbCover(
            state.coverId.orEmpty(), state.coverHash, state.title, CoverSize.Full,
            Modifier.size(size).shadow(16.dp, RoundedCornerShape(6.dp)),
            RoundedCornerShape(6.dp),
        )
    }
}

@Composable
private fun ErrorAlert(message: String, onRetry: () -> Unit) {
    val c = SbTheme.colors
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 24.dp).padding(top = 12.dp).background(c.dangerBg, RoundedCornerShape(8.dp)).padding(start = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(message, color = c.dangerText, fontSize = 13.sp, modifier = Modifier.weight(1f).padding(vertical = 10.dp))
        Box(
            Modifier.heightIn(min = 44.dp).clickable(role = Role.Button, onClick = onRetry).padding(horizontal = 14.dp).testTag("player_retry"),
            contentAlignment = Alignment.Center,
        ) { Text("Retry", color = c.text, fontSize = 13.sp, fontWeight = FontWeight.Bold) }
    }
}

/** Playback paused by a lost connection: not an error, it carries on by itself when the network is back. */
@Composable
private fun WaitingNotice() {
    val c = SbTheme.colors
    Text(
        RecoveryPolicy.WAITING,
        color = c.muted,
        fontSize = 13.sp,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp).padding(top = 12.dp).testTag("player_waiting"),
    )
}

/** What the speed and sleep buttons need from the screen. */
class SpokenExtras(
    val onSpeed: () -> Unit = {},
    val onSleep: () -> Unit = {},
    val onBookmark: () -> Unit = {},
    val onBookmarks: () -> Unit = {},
    val onChapters: () -> Unit = {},
    /** Opens the flag menu for the segment the Skip button is showing. */
    val onSkipMenu: () -> Unit = {},
    /** Opens the share sheet for the loaded item; null (sharing off) hides the button. */
    val onShare: (() -> Unit)? = null,
)

/**
 * "Skip sponsor" while the position is inside a skip segment (YOUTUBE-ADSKIP-SPEC 7.1), with a menu to turn the segment
 * off or report it. Not drawn when nothing is active.
 */
@Composable
fun SkipSegmentRow(skip: SkipUiState, onSkip: () -> Unit, onMenu: () -> Unit, modifier: Modifier = Modifier) {
    val active = skip.active ?: return
    val c = SbTheme.colors
    val label = SegmentCategories.skipLabel(active.category)
    Row(modifier.fillMaxWidth().padding(horizontal = 24.dp).padding(top = 10.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
        Row(
            Modifier
                .heightIn(min = 48.dp)
                .background(c.accent, RoundedCornerShape(50))
                .clickable(role = Role.Button, onClick = onSkip)
                .padding(horizontal = 22.dp)
                .testTag(PlayerTags.SkipSegment),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            SbIconView(SbIcon.SkipNext, c.onAccent, size = 18.dp)
            Text(label, color = c.onAccent, fontSize = 15.sp, fontWeight = FontWeight.Bold)
        }
        PlayerIconButton(SbIcon.More, "Skip segment options", onMenu, size = 48.dp, tint = c.muted, modifier = Modifier.testTag(PlayerTags.SkipMenu))
    }
}

/**
 * The book player: a chapter-scoped scrubber (the whole book when it has no chapters), "Book: N% . time left",
 * previous and next chapter, skip back and forward, and Speed, Sleep, Bookmark and Chapters under it.
 */
@Composable
fun BookPlayerContent(
    state: PlayerState,
    positionMs: Long,
    client: PlayerClient,
    onCollapse: () -> Unit,
    extras: SpokenExtras,
    modifier: Modifier = Modifier,
    skipBackSeconds: Int = 15,
    skipForwardSeconds: Int = 30,
) {
    val c = SbTheme.colors
    val timeline = state.book
    val scope = timeline?.scopeAt(positionMs)
    val chaptered = scope != null && scope.number > 0
    val scrubStart = if (chaptered) scope!!.startMs else 0L
    val scrubDuration = if (chaptered) scope!!.durationMs else state.durationMs
    val scrubPosition = if (chaptered) scope!!.positionMs else positionMs
    PlayerBackdrop(state.title, modifier.testTag(PlayerTags.Full)) {
        PlayerHeader(state.title.uppercase(), onCollapse) {
            PlayerIconButton(SbIcon.Chapters, "Chapters", extras.onChapters, size = 44.dp)
        }
        BigCover(state, 300.dp)
        Column(Modifier.padding(horizontal = 24.dp).padding(top = 22.dp)) {
            Text(
                if (chaptered) scope!!.title.ifBlank { "Chapter ${scope.number}" } else state.title,
                color = c.text, fontSize = 24.sp, fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis,
            )
            Text(state.subtitle, color = c.text2, fontSize = 14.sp, modifier = Modifier.padding(top = 4.dp), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        state.error?.let { ErrorAlert(it, client::retry) }
        if (state.error == null && state.waitingForNetwork) WaitingNotice()
        Column(Modifier.padding(horizontal = 20.dp).padding(top = 6.dp)) {
            Scrubber(scrubPosition, scrubDuration, { client.seekTo(scrubStart + it) }, Modifier.testTag(PlayerTags.Scrubber), label = if (chaptered) "Chapter progress" else "Book progress")
            Text(
                "Book: ${formatPercent(positionMs, state.durationMs)}% · ${formatLeft(state.durationMs - positionMs)}",
                color = c.muted, fontSize = 12.sp, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(top = 2.dp),
            )
        }
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(top = 4.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            PlayerIconButton(SbIcon.SkipPrev, "Previous chapter", client::previousChapter, enabled = chaptered)
            SkipButton(false, skipBackSeconds, "Back $skipBackSeconds seconds", client::skipBack)
            PlayPauseButton(state.isPlaying, client::toggle, Modifier.testTag(PlayerTags.PlayPause), buffering = state.buffering)
            SkipButton(true, skipForwardSeconds, "Forward $skipForwardSeconds seconds", client::skipForward)
            PlayerIconButton(SbIcon.SkipNext, "Next chapter", client::nextChapter, enabled = chaptered && timeline?.nextChapterTarget(positionMs) != null)
        }
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp).padding(top = 14.dp)) {
            ExtraButton("Speed", extras.onSpeed, Modifier.weight(1f), active = state.speed != 1f, description = "Playback speed ${speedLabel(state.speed)}") {
                Text(speedLabel(state.speed), color = it, fontSize = 16.sp, fontWeight = FontWeight.Bold)
            }
            ExtraButton(sleepCaption(state.sleep), extras.onSleep, Modifier.weight(1f), active = state.sleep.mode != SleepMode.Off) {
                SbIconView(SbIcon.Moon, it)
            }
            ExtraButton("Add bookmark", extras.onBookmark, Modifier.weight(1f)) { SbIconView(SbIcon.Bookmark, it) }
            ExtraButton("Bookmarks", extras.onBookmarks, Modifier.weight(1f)) { SbIconView(SbIcon.Chapters, it) }
            extras.onShare?.let { share -> ExtraButton("Share", share, Modifier.weight(1f).testTag("player_share"), description = "Share a clip") { SbIconView(SbIcon.Share, it) } }
        }
    }
}

/** The podcast episode player: whole-episode scrubber, skip back and forward, Speed and Sleep. */
@Composable
fun EpisodePlayerContent(
    state: PlayerState,
    positionMs: Long,
    client: PlayerClient,
    onCollapse: () -> Unit,
    extras: SpokenExtras,
    modifier: Modifier = Modifier,
    skipBackSeconds: Int = 15,
    skipForwardSeconds: Int = 30,
    skip: SkipUiState = SkipUiState(),
) {
    val c = SbTheme.colors
    PlayerBackdrop(state.title, modifier.testTag(PlayerTags.Full)) {
        PlayerHeader(state.subtitle.uppercase(), onCollapse) { Box(Modifier.size(44.dp)) }
        BigCover(state, 300.dp)
        Column(Modifier.padding(horizontal = 24.dp).padding(top = 22.dp)) {
            Text(state.title, color = c.text, fontSize = 22.sp, fontWeight = FontWeight.Bold, maxLines = 3, overflow = TextOverflow.Ellipsis)
            Text(state.subtitle, color = c.text2, fontSize = 14.sp, modifier = Modifier.padding(top = 4.dp), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        state.error?.let { ErrorAlert(it, client::retry) }
        if (state.error == null && state.waitingForNetwork) WaitingNotice()
        Column(Modifier.padding(horizontal = 20.dp).padding(top = 6.dp)) {
            Scrubber(positionMs, state.durationMs, client::seekTo, Modifier.testTag(PlayerTags.Scrubber), label = "Episode progress")
            Text(
                "${formatPercent(positionMs, state.durationMs)}% · ${formatLeft(state.durationMs - positionMs)}",
                color = c.muted, fontSize = 12.sp, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(top = 2.dp),
            )
        }
        SkipSegmentRow(skip, client::skipSegment, extras.onSkipMenu)
        Row(Modifier.fillMaxWidth().padding(horizontal = 40.dp).padding(top = 4.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            SkipButton(false, skipBackSeconds, "Back $skipBackSeconds seconds", client::skipBack)
            PlayPauseButton(state.isPlaying, client::toggle, Modifier.testTag(PlayerTags.PlayPause), buffering = state.buffering)
            SkipButton(true, skipForwardSeconds, "Forward $skipForwardSeconds seconds", client::skipForward)
        }
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp).padding(top = 14.dp)) {
            ExtraButton("Speed", extras.onSpeed, Modifier.weight(1f), active = state.speed != 1f, description = "Playback speed ${speedLabel(state.speed)}") {
                Text(speedLabel(state.speed), color = it, fontSize = 16.sp, fontWeight = FontWeight.Bold)
            }
            ExtraButton(sleepCaption(state.sleep), extras.onSleep, Modifier.weight(1f), active = state.sleep.mode != SleepMode.Off) {
                SbIconView(SbIcon.Moon, it)
            }
            extras.onShare?.let { share -> ExtraButton("Share", share, Modifier.weight(1f).testTag("player_share"), description = "Share a clip") { SbIconView(SbIcon.Share, it) } }
        }
    }
}

/** What the music player's menus need from the screen. */
class MusicExtras(
    val onQueue: () -> Unit = {},
    val onMore: () -> Unit = {},
    val onArtist: () -> Unit = {},
    val onAddToPlaylist: () -> Unit = {},
)

private fun playingFrom(state: PlayerState): String {
    val ctx = state.context ?: return ""
    return when (ctx.type) {
        "album" -> "Playing from album · ${ctx.name}"
        "playlist" -> "Playing from playlist · ${ctx.name}"
        "radio" -> "Playing from radio · ${ctx.name}"
        "liked" -> "Playing from Liked Songs"
        "genre" -> "Playing from genre · ${ctx.name}"
        else -> if (ctx.virtual) "Playing from Downloaded" else ctx.name.takeIf { it.isNotBlank() }?.let { "Playing from $it" } ?: ""
    }
}

/**
 * The music player: cover, title with the artist, a like button and add to playlist, scrubber, shuffle, previous,
 * play, next and repeat (a "1" badge for repeat one), the autoplay banner and an Up next card.
 */
@Composable
fun MusicPlayerContent(
    state: PlayerState,
    positionMs: Long,
    client: PlayerClient,
    onCollapse: () -> Unit,
    extras: MusicExtras,
    modifier: Modifier = Modifier,
) {
    val c = SbTheme.colors
    var showAll by remember { mutableStateOf(false) }
    PlayerBackdrop(state.title, modifier.testTag(PlayerTags.Full)) {
        PlayerHeader(playingFrom(state), onCollapse) {
            PlayerIconButton(SbIcon.More, "More options", extras.onMore, size = 44.dp)
        }
        state.autoplay?.let { banner ->
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 24.dp).padding(top = 8.dp).background(c.chip, RoundedCornerShape(8.dp)).padding(start = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Autoplay: " + banner.contextName.replaceFirstChar { it.lowercase() }, color = c.text2, fontSize = 12.sp, modifier = Modifier.weight(1f).padding(vertical = 8.dp))
                PlayerIconButton(SbIcon.Close, "Stop autoplay", client::stopAutoplay, size = 40.dp, iconSize = 16.dp)
            }
        }
        BigCover(state, 272.dp)
        Row(Modifier.fillMaxWidth().padding(start = 24.dp, end = 8.dp).padding(top = 14.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(state.title, color = c.text, fontSize = 24.sp, fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(
                    state.subtitle, color = c.text2, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.clickable(enabled = state.artistId != null, role = Role.Button, onClick = extras.onArtist).padding(top = 2.dp),
                )
            }
            val ui = LocalLibraryUi.current
            val liked = ui.collectLiked()
            val id = state.trackId
            val isLiked = id != null && id in liked
            PlayerIconButton(SbIcon.Playlist, "Add to playlist", extras.onAddToPlaylist, size = 48.dp, tint = c.muted, enabled = id != null)
            PlayerIconButton(
                if (isLiked) SbIcon.HeartFilled else SbIcon.Heart, if (isLiked) "Liked" else "Like",
                { if (id != null) ui.write({ setLiked(listOf(id), !isLiked) }) },
                size = 48.dp, tint = if (isLiked) c.accentText else c.muted, enabled = id != null,
            )
        }
        state.error?.let { ErrorAlert(it, client::retry) }
        if (state.error == null && state.waitingForNetwork) WaitingNotice()
        Column(Modifier.padding(horizontal = 20.dp).padding(top = 6.dp)) {
            Scrubber(positionMs, state.durationMs, client::seekTo, Modifier.testTag(PlayerTags.Scrubber), label = "Track progress")
        }
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(top = 4.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            Box(contentAlignment = Alignment.BottomCenter) {
                PlayerIconButton(SbIcon.Shuffle, if (state.shuffle) "Shuffle on" else "Shuffle off", client::toggleShuffle, tint = if (state.shuffle) c.accentText else c.text)
                if (state.shuffle) Box(Modifier.padding(bottom = 4.dp).size(4.dp).background(c.accentText, CircleShape))
            }
            PlayerIconButton(SbIcon.SkipPrev, "Previous track", client::previous, size = 52.dp, iconSize = 30.dp)
            PlayPauseButton(state.isPlaying, client::toggle, Modifier.testTag(PlayerTags.PlayPause), buffering = state.buffering)
            PlayerIconButton(SbIcon.SkipNext, "Next track", client::next, size = 52.dp, iconSize = 30.dp, enabled = state.hasNext || state.repeat == RepeatChoice.All)
            Box(contentAlignment = Alignment.Center) {
                val label = when (state.repeat) { RepeatChoice.Off -> "Repeat off"; RepeatChoice.All -> "Repeat all"; RepeatChoice.One -> "Repeat one" }
                PlayerIconButton(SbIcon.Repeat, label, client::cycleRepeat, tint = if (state.repeat != RepeatChoice.Off) c.accentText else c.text)
                if (state.repeat == RepeatChoice.One) Text("1", color = c.accentText, fontSize = 9.sp, fontWeight = FontWeight.Bold)
            }
        }
        if (state.repeat == RepeatChoice.One) {
            Text("Repeating this song", color = c.muted, fontSize = 12.sp, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(top = 6.dp))
        }
        UpNextCard(state, showAll, { showAll = !showAll }, client, extras)
    }
}

@Composable
private fun UpNextCard(state: PlayerState, showAll: Boolean, onToggle: () -> Unit, client: PlayerClient, extras: MusicExtras) {
    val c = SbTheme.colors
    if (state.upNext.isEmpty()) return
    val shown = if (showAll) state.upNext else state.upNext.take(3)
    Column(Modifier.fillMaxWidth().padding(16.dp).background(c.surface.copy(alpha = 0.7f), RoundedCornerShape(12.dp)).padding(vertical = 8.dp)) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("Up next", color = c.text, fontSize = 14.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
            if (state.upNext.size > 3) {
                Text(
                    if (showAll) "Show fewer" else "Show all", color = c.accentText, fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.heightIn(min = 44.dp).clickable(role = Role.Button, onClick = onToggle).padding(start = 12.dp).wrapCenter(),
                )
            }
            Text(
                "Queue", color = c.accentText, fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
                modifier = Modifier.heightIn(min = 44.dp).clickable(role = Role.Button, onClick = extras.onQueue).padding(start = 16.dp).wrapCenter().testTag("player_queue"),
            )
        }
        shown.forEach { e ->
            Row(
                Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable(role = Role.Button) { client.jumpTo(e.index) }.padding(horizontal = 16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                SbCover(e.albumId, e.coverHash, e.title, CoverSize.Thumb, Modifier.size(40.dp), RoundedCornerShape(4.dp))
                Column(Modifier.weight(1f)) {
                    Text(e.title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(e.artist, color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

private fun Modifier.wrapCenter(): Modifier = this.then(Modifier.padding(vertical = 12.dp))

/** The length of a book as a short phrase for notices (`6h 12m`). */
fun bookLength(ms: Long) = formatDuration(ms)
