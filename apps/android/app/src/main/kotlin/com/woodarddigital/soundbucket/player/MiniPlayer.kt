package com.woodarddigital.soundbucket.player

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbProgressBar
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatClock
import com.woodarddigital.soundbucket.core.designsystem.formatLeft
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.core.player.PlayKind
import com.woodarddigital.soundbucket.core.player.PlayerClient
import com.woodarddigital.soundbucket.core.player.PlayerState
import com.woodarddigital.soundbucket.core.player.RecoveryPolicy

/** The two lines of the mini player and the fraction played. Pure, so it can be tested. */
data class MiniTexts(val title: String, val subtitle: String, val fraction: Float)

fun miniTexts(state: PlayerState, positionMs: Long): MiniTexts {
    val duration = state.durationMs
    val fraction = if (duration > 0) (positionMs.toFloat() / duration).coerceIn(0f, 1f) else 0f
    val left = (duration - positionMs).coerceAtLeast(0)
    val sub = state.error ?: (if (state.waitingForNetwork) RecoveryPolicy.WAITING else null) ?: when (state.kind) {
        PlayKind.Book -> "${state.title} · ${formatLeft(left)}"
        PlayKind.Episode -> "${state.subtitle} · ${formatLeft(left)}"
        PlayKind.Track -> state.subtitle
        null -> ""
    }
    val title = when (state.kind) {
        PlayKind.Book -> state.book?.scopeAt(positionMs)?.takeIf { it.number > 0 }?.let { "Chapter ${it.number}" } ?: state.title
        else -> state.title
    }
    return MiniTexts(title, sub, if (state.kind == PlayKind.Book) bookFraction(state, positionMs, fraction) else fraction)
}

private fun bookFraction(state: PlayerState, positionMs: Long, whole: Float): Float {
    val scope = state.book?.scopeAt(positionMs)?.takeIf { it.number > 0 } ?: return whole
    return if (scope.durationMs > 0) (scope.positionMs.toFloat() / scope.durationMs).coerceIn(0f, 1f) else whole
}

/**
 * The compact player above the navigation, on every screen: cover, title, "<subtitle> · time left", play and pause,
 * and a 2 dp progress line. The whole row opens the full player. Books and episodes keep skip-forward; music keeps next.
 */
@Composable
fun MiniPlayer(
    state: PlayerState,
    positionMs: Long,
    client: PlayerClient,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
    skipForwardSeconds: Int = 30,
) {
    val c = SbTheme.colors
    val t = miniTexts(state, positionMs)
    val shape = RoundedCornerShape(SbTheme.shape.cardRadiusDp.coerceAtLeast(4).dp)
    Column(
        modifier
            .fillMaxWidth()
            .padding(horizontal = 8.dp, vertical = 4.dp)
            .clip(shape)
            .background(c.playerBg, shape)
            .testTag(PlayerTags.Mini),
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 58.dp)
                .clickable(role = Role.Button, onClick = onOpen)
                .padding(start = 8.dp, end = 4.dp)
                .semantics { contentDescription = "Open player, ${t.title}" },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            SbCover(state.coverId.orEmpty(), state.coverHash, state.title, CoverSize.Thumb, Modifier.size(42.dp), RoundedCornerShape(4.dp))
            Column(Modifier.weight(1f)) {
                Text(t.title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    t.subtitle,
                    color = if (state.error != null) c.dangerText else c.muted,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (state.kind == PlayKind.Track) {
                PlayerIconButton(SbIcon.Heart, "Like (coming soon)", {}, size = 44.dp, enabled = false)
            }
            Box(
                Modifier
                    .size(44.dp)
                    .clip(CircleShape)
                    .background(c.accent, CircleShape)
                    .clickable(role = Role.Button) { client.toggle() }
                    .semantics {
                        contentDescription = if (state.isPlaying || state.buffering) "Pause" else "Play"
                        if (state.buffering) stateDescription = LOADING_DESCRIPTION
                    }
                    .testTag(PlayerTags.PlayPause),
                contentAlignment = Alignment.Center,
            ) {
                if (state.isPlaying || state.buffering) SbIconView(SbIcon.PauseFilled, c.onAccent, size = 20.dp)
                else SbIconView(SbIcon.Play, c.onAccent, Modifier.padding(start = 2.dp), size = 20.dp)
                if (state.buffering) BufferingRing(44.dp)
            }
            if (state.kind == PlayKind.Track) {
                PlayerIconButton(SbIcon.SkipNext, "Next track", client::next, size = 44.dp, enabled = state.hasNext)
            } else {
                SkipButtonMini(skipForwardSeconds, client)
            }
        }
        SbProgressBar(t.fraction, height = 2.dp)
    }
}

@Composable
private fun SkipButtonMini(seconds: Int, client: PlayerClient) {
    val c = SbTheme.colors
    Box(
        Modifier
            .size(44.dp)
            .clip(CircleShape)
            .clickable(role = Role.Button) { client.skipForward() }
            .semantics { contentDescription = "Forward $seconds seconds" },
        contentAlignment = Alignment.Center,
    ) {
        SbIconView(SbIcon.Forward, c.text, size = 30.dp, strokeWidth = 1.6f)
        Text(seconds.toString(), color = c.text, fontSize = 9.sp, fontWeight = FontWeight.Bold)
    }
}

/** `1:12 / 4:43` for the music bar and tests. */
fun musicTimes(positionMs: Long, durationMs: Long) = "${formatClock(positionMs)} / ${formatClock(durationMs)}"
