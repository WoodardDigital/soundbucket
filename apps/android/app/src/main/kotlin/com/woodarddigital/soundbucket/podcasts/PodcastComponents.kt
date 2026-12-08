package com.woodarddigital.soundbucket.podcasts

import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.downloads.DownloadButton
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.designsystem.CoverRef
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbProgressBar
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.PodcastSummary
import com.woodarddigital.soundbucket.core.network.CoverSize
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/** A tiny snackbar: [show] a line at the bottom of the screen. Put [NoticeHost] inside the screen's content box. */
class Notice internal constructor(internal val host: SnackbarHostState, private val scope: CoroutineScope) {
    fun show(text: String) {
        scope.launch {
            host.currentSnackbarData?.dismiss()
            host.showSnackbar(text)
        }
    }
}

@Composable
fun rememberNotice(): Notice {
    val host = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    return remember(host, scope) { Notice(host, scope) }
}

/** Draws the [Notice] snackbar at the bottom of the box it is placed in. */
@Composable
fun BoxScope.NoticeHost(notice: Notice) {
    val c = SbTheme.colors
    SnackbarHost(notice.host, Modifier.align(Alignment.BottomCenter).padding(8.dp)) { data ->
        Snackbar(data, containerColor = c.surface2, contentColor = c.text, shape = RoundedCornerShape(8.dp))
    }
}

/** The corner badge (`99+` above 99). */
@Composable
private fun UnplayedBadge(text: String, label: String, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    Box(
        modifier
            .heightIn(min = 22.dp)
            .background(c.accent, RoundedCornerShape(11.dp))
            .padding(horizontal = 6.dp)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Text(text, color = c.onAccent, fontSize = 12.sp, fontWeight = FontWeight.Bold)
    }
}

/**
 * A show on the Podcasts grid and in the search results: cover, an unplayed badge (hidden at 0) and a "Not updating"
 * overlay when the feed is failing, then the name.
 */
@Composable
fun ShowTile(show: PodcastSummary, onClick: () -> Unit, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    Column(
        modifier.clickable(role = Role.Button, onClick = onClick).testTag("show_${show.id}"),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(Modifier.fillMaxWidth()) {
            SbCover(show.id, show.coverHash, show.title, CoverSize.Thumb, Modifier.fillMaxWidth(), RoundedCornerShape(6.dp))
            badgeText(show.unplayedCount)?.let {
                UnplayedBadge(it, badgeLabel(show.unplayedCount), Modifier.align(Alignment.TopEnd).padding(6.dp))
            }
            if (show.feedStatus == "error") {
                Text(
                    "Not updating",
                    color = c.dangerText,
                    fontSize = 10.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier
                        .align(Alignment.BottomStart)
                        .padding(6.dp)
                        .background(androidx.compose.ui.graphics.Color.Black.copy(alpha = 0.7f), RoundedCornerShape(4.dp))
                        .padding(horizontal = 6.dp, vertical = 2.dp),
                )
            }
        }
        Text(show.title, color = c.text, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** The round play button of a list row. */
@Composable
fun RoundPlayButton(label: String, onClick: () -> Unit, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    Box(
        modifier
            .size(44.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Box(Modifier.size(36.dp).background(c.text, CircleShape), contentAlignment = Alignment.Center) {
            SbIconView(SbIcon.Play, c.bg, Modifier.padding(start = 2.dp), size = 16.dp)
        }
    }
}

/**
 * Latest-episodes row (list variant): the show's cover (opens the show), the title and `Show · Today · 46 min`, and a
 * round play button.
 */
@Composable
fun EpisodeListRow(
    ep: EpisodeSummary,
    onOpenShow: () -> Unit,
    onPlay: () -> Unit,
    modifier: Modifier = Modifier,
    now: Long = System.currentTimeMillis(),
) {
    val c = SbTheme.colors
    Row(
        modifier.fillMaxWidth().padding(horizontal = SbDimens.screenPadding, vertical = 8.dp).testTag("episode_${ep.id}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(Modifier.size(52.dp).clickable(role = Role.Button, onClick = onOpenShow).semantics { contentDescription = "Open ${ep.podcastTitle}" }) {
            SbCover(ep.podcastId, ep.coverHash, ep.podcastTitle, CoverSize.Thumb, Modifier.size(52.dp), RoundedCornerShape(6.dp))
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                ep.title,
                color = if (isPlayed(ep)) c.dim else c.text,
                fontSize = 14.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(episodeMeta(ep, withShow = true, now = now), color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        RoundPlayButton("Play ${ep.title}", onPlay)
    }
}

/**
 * Episode row on a show's page: a played check and dimmed title, the meta line with `Video` / `On server` tags, a 4 dp
 * progress bar while in progress, and a More button.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun EpisodeShowRow(
    ep: EpisodeSummary,
    onPlay: () -> Unit,
    onMore: () -> Unit,
    modifier: Modifier = Modifier,
    now: Long = System.currentTimeMillis(),
    /** Null when not selecting; else whether this row is picked (a tap then toggles it). */
    selected: Boolean? = null,
    onToggle: () -> Unit = {},
    /** Long-press: start selecting with this row. Null keeps long-press as More. */
    onSelect: (() -> Unit)? = null,
    /** A YouTube show: say "Downloading…" and the like for an episode without a copy yet. */
    youtube: Boolean = false,
) {
    val c = SbTheme.colors
    val played = isPlayed(ep)
    val selecting = selected != null
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = 64.dp)
            .then(if (selecting) Modifier.clickable(role = Role.Checkbox, onClick = onToggle) else Modifier)
            .padding(start = SbDimens.screenPadding, end = if (selecting) SbDimens.screenPadding else 4.dp, top = 8.dp, bottom = 8.dp)
            .testTag("episode_${ep.id}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(if (selecting) 12.dp else 0.dp),
    ) {
        if (selected != null) SelectMark(selected)
        Column(
            Modifier
                .weight(1f)
                .heightIn(min = 48.dp)
                .then(
                    if (selecting) {
                        Modifier
                    } else {
                        Modifier.combinedClickable(
                            role = Role.Button,
                            onClick = onPlay,
                            onLongClickLabel = if (onSelect != null) EpisodeSelectionText.Select else null,
                            onLongClick = onSelect ?: onMore,
                        )
                    },
                ),
            verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (played) {
                    SbIconView(SbIcon.Check, c.dim, Modifier.semantics { contentDescription = "Played" }, size = 16.dp)
                }
                Text(
                    ep.title,
                    color = if (played) c.dim else c.text,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(episodeMeta(ep, now = now), color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                if (youtube) youtubeRowNote(ep.preserveState, ep.preserved)?.let { Text(it, color = c.muted, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, modifier = Modifier.testTag("episode_note_${ep.id}")) }
                if (ep.mediaKind == "video") Tag("Video", accent = false)
                if (ep.preserved || ep.pinned) Tag("On server", accent = true)
            }
            if (isInProgress(ep)) {
                SbProgressBar(episodeProgressPct(ep) / 100f, height = 4.dp)
            }
        }
        if (!selecting) {
            // The web's DlToggle: only for an episode the account may download (or one that already has a download).
            EpisodeDownloadToggle(ep.id, ep.canDownload, ep.title)
            Box(
                Modifier.size(44.dp).clickable(role = Role.Button, onClick = onMore).semantics { contentDescription = "More options for ${ep.title}" },
                contentAlignment = Alignment.Center,
            ) { SbIconView(SbIcon.More, c.muted, size = 20.dp) }
        }
    }
}

@Composable
private fun EpisodeDownloadToggle(episodeId: String, canDownload: Boolean, title: String) {
    DownloadButton(DownloadKind.EPISODE, episodeId, canDownload, title)
}

@Composable
private fun Tag(text: String, accent: Boolean) {
    val c = SbTheme.colors
    Text(
        text.uppercase(),
        color = if (accent) c.accentText else c.text2,
        fontSize = 10.sp,
        fontWeight = FontWeight.Bold,
        letterSpacing = 0.3.sp,
        modifier = Modifier.background(c.chip, RoundedCornerShape(4.dp)).padding(horizontal = 6.dp, vertical = 1.dp),
    )
}
