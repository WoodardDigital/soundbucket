package com.woodarddigital.soundbucket.player

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatClock
import com.woodarddigital.soundbucket.core.designsystem.formatSpoken
import com.woodarddigital.soundbucket.core.player.PlayerClient
import com.woodarddigital.soundbucket.core.player.PlayerState
import kotlinx.coroutines.delay

/** Test tags on the player, for UI tests. */
object PlayerTags {
    const val Mini = "player_mini"
    const val Full = "player_full"
    const val PlayPause = "player_play_pause"
    const val Scrubber = "player_scrubber"
    const val SkipSegment = "player_skip_segment"
    const val SkipMenu = "player_skip_menu"
}

/**
 * The player's position in ms, read from the client. It ticks every [intervalMs] only while [state] is playing and the
 * UI is at least STARTED, so a backgrounded or paused player costs no wakeups. A seek (new `positionEpoch`) re-reads it.
 */
@Composable
fun rememberPlayerPosition(client: PlayerClient, state: PlayerState, intervalMs: Long = 500): State<Long> {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    return produceState(client.positionMs(), client, state.mediaId, state.isPlaying, state.positionEpoch) {
        value = client.positionMs()
        if (!state.isPlaying) return@produceState
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                value = client.positionMs()
                delay(intervalMs)
            }
        }
    }
}

/** A plain icon button 44 dp or bigger. */
@Composable
fun PlayerIconButton(
    icon: SbIcon,
    description: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color = SbTheme.colors.text,
    size: Dp = 48.dp,
    iconSize: Dp = 24.dp,
    enabled: Boolean = true,
) {
    Box(
        modifier
            .size(size)
            .clip(CircleShape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) { SbIconView(icon, if (enabled) tint else tint.copy(alpha = 0.35f), size = iconSize) }
}

/** The skip arrow with its number over it ("15" / "30"). */
@Composable
fun SkipButton(forward: Boolean, seconds: Int, description: String, onClick: () -> Unit, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    Box(
        modifier
            .size(52.dp)
            .clip(CircleShape)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) {
        SbIconView(if (forward) SbIcon.Forward else SbIcon.Rewind, c.text, size = 36.dp, strokeWidth = 1.6f)
        Text(seconds.toString(), color = c.text, fontSize = 10.sp, fontWeight = FontWeight.Bold)
    }
}

/** The spinning ring drawn on the accent play button while the listener waits for audio. Inset so the button does not grow. */
@Composable
fun BufferingRing(size: Dp) {
    CircularProgressIndicator(Modifier.size(size - 8.dp), color = SbTheme.colors.onAccent, strokeWidth = 2.5.dp)
}

/** Read out in place of the play state while audio is loading. */
const val LOADING_DESCRIPTION = "Loading"

/**
 * The big round accent play and pause button. While [buffering] (the listener asked to play and is waiting for audio) it
 * keeps the pause icon, stays tappable, and a ring spins around the icon.
 */
@Composable
fun PlayPauseButton(
    playing: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    size: Dp = 72.dp,
    buffering: Boolean = false,
) {
    val c = SbTheme.colors
    Box(
        modifier
            .size(size)
            .clip(CircleShape)
            .background(c.accent, CircleShape)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics {
                contentDescription = if (playing || buffering) "Pause" else "Play"
                if (buffering) stateDescription = LOADING_DESCRIPTION
            },
        contentAlignment = Alignment.Center,
    ) {
        if (playing || buffering) SbIconView(SbIcon.PauseFilled, c.onAccent, size = size * 0.44f)
        else SbIconView(SbIcon.Play, c.onAccent, Modifier.padding(start = 3.dp), size = size * 0.44f)
        if (buffering) BufferingRing(size)
    }
}

/**
 * The scrubber: a 4 dp track with a 12 dp thumb, elapsed on the left and "-remaining" on the right. [positionMs] and
 * [durationMs] are scoped by the caller (a chapter, a whole track). Dragging shows the drag position; the seek happens
 * when the finger lifts.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun Scrubber(
    positionMs: Long,
    durationMs: Long,
    onSeek: (Long) -> Unit,
    modifier: Modifier = Modifier,
    label: String = "Progress",
) {
    val c = SbTheme.colors
    var dragging by remember { mutableStateOf(false) }
    var drag by remember { mutableFloatStateOf(0f) }
    val max = durationMs.coerceAtLeast(1).toFloat()
    val shown = if (dragging) drag else positionMs.coerceIn(0, durationMs.coerceAtLeast(0)).toFloat()
    Column(modifier.fillMaxWidth()) {
        Slider(
            value = shown.coerceIn(0f, max),
            onValueChange = { dragging = true; drag = it },
            onValueChangeFinished = {
                dragging = false
                onSeek(drag.toLong())
            },
            valueRange = 0f..max,
            enabled = durationMs > 0,
            colors = SliderDefaults.colors(
                thumbColor = c.text,
                activeTrackColor = c.text,
                inactiveTrackColor = c.text.copy(alpha = 0.2f),
                disabledThumbColor = c.text.copy(alpha = 0.3f),
                disabledActiveTrackColor = c.text.copy(alpha = 0.3f),
                disabledInactiveTrackColor = c.text.copy(alpha = 0.15f),
            ),
            thumb = { Box(Modifier.size(12.dp).background(c.text, CircleShape)) },
            track = { state ->
                val fraction = if (state.valueRange.endInclusive > state.valueRange.start) {
                    ((state.value - state.valueRange.start) / (state.valueRange.endInclusive - state.valueRange.start)).coerceIn(0f, 1f)
                } else 0f
                val inactive = if (durationMs > 0) c.text.copy(alpha = 0.2f) else c.text.copy(alpha = 0.15f)
                Box(Modifier.fillMaxWidth().height(4.dp).clip(RoundedCornerShape(2.dp)).background(inactive)) {
                    Box(Modifier.fillMaxWidth(fraction).fillMaxHeight().background(c.text))
                }
            },
            modifier = Modifier
                .semantics { contentDescription = "$label ${formatSpoken(shown.toLong())} of ${formatSpoken(durationMs)}" },
        )
        Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp), horizontalArrangement = androidx.compose.foundation.layout.Arrangement.SpaceBetween) {
            Text(formatClock(shown.toLong()), color = c.text2, fontSize = 12.sp)
            Text("-" + formatClock((durationMs - shown.toLong()).coerceAtLeast(0)), color = c.text2, fontSize = 12.sp)
        }
    }
}

/** A labelled action under the transport (Speed, Sleep timer, Bookmark, Chapters). [active] draws it in the accent. */
@Composable
fun ExtraButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    active: Boolean = false,
    description: String = label,
    icon: @Composable (Color) -> Unit,
) {
    val c = SbTheme.colors
    val tint = if (active) c.accentText else c.text
    Column(
        modifier
            .clip(androidx.compose.foundation.shape.RoundedCornerShape(12.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(vertical = 8.dp)
            .semantics { contentDescription = description },
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = androidx.compose.foundation.layout.Arrangement.spacedBy(4.dp),
    ) {
        Box(Modifier.heightIn(min = 28.dp), contentAlignment = Alignment.Center) { icon(tint) }
        Text(label, color = tint, fontSize = 11.sp, maxLines = 1)
    }
}
