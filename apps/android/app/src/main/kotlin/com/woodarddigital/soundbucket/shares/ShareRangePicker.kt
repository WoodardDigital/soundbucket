package com.woodarddigital.soundbucket.shares

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.RangeSlider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatClock

object ShareTags {
    const val Sheet = "share_sheet"
    const val Open = "share_open"
    const val Checking = "share_checking"
    const val Unknown = "share_unknown_length"
    const val Slider = "share_slider"
    const val Overview = "share_overview"
    const val Preview = "share_preview"
    const val Create = "share_create"
    const val StartHere = "share_start_here"
    const val Copy = "share_copy"
    const val Share = "share_share"
    const val Link = "share_link"
    const val Done = "share_done"
    const val Retry = "share_retry"
    const val PlaylistConfirm = "share_playlist_confirm"
    fun nudge(handle: String, deltaMs: Long) = "share_nudge_${handle}_${deltaMs}"
}

/** The nudge steps, in ms, in the order the buttons show them. */
val NudgeStepsMs = listOf(-5_000L, -1_000L, 1_000L, 1_000L * 5)

/** "5 seconds" / "1 second", for a nudge button's spoken label. */
internal fun secondsWords(ms: Long): String {
    val s = kotlin.math.abs(ms) / 1000
    return if (s == 1L) "1 second" else "$s seconds"
}

/** How the start, the end and the length read aloud and on screen: `Start 1:30 · End 2:00 · 30 seconds`. */
fun rangeSummary(r: ShareRange): String = "Start ${formatClock(r.startMs)} · End ${formatClock(r.endMs)} · ${ShareText.capText(r.lengthMs)}"

/**
 * The range picker: for a long item, the overview bar (drag it to slide the window); the two-handle slider; the start and
 * end times; and a nudge row for each handle. [onStartDrag] and [onEndDrag] get raw ms values inside the window.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ShareRangePicker(
    range: ShareRange,
    enabled: Boolean,
    onDragStart: (Float) -> Unit,
    onDragEnd: (Float) -> Unit,
    onNudgeStart: (Long) -> Unit,
    onNudgeEnd: (Long) -> Unit,
    onMoveWindow: (Long) -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = SbTheme.colors
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (range.windowed) {
            OverviewBar(range, enabled, onMoveWindow)
            Text(
                "Showing ${formatClock(range.sliderStartMs)} to ${formatClock(range.sliderEndMs)} of ${formatClock(range.durationMs)}",
                color = c.muted, fontSize = 12.sp,
            )
        }
        RangeSlider(
            value = range.startMs.toFloat()..range.endMs.toFloat(),
            onValueChange = { v ->
                // Whichever handle moved further is the one being dragged.
                val ds = kotlin.math.abs(v.start - range.startMs)
                val de = kotlin.math.abs(v.endInclusive - range.endMs)
                if (ds >= de) onDragStart(v.start) else onDragEnd(v.endInclusive)
            },
            valueRange = range.sliderStartMs.toFloat()..range.sliderEndMs.toFloat(),
            enabled = enabled,
            // The default thumbs read their raw value (milliseconds) aloud. The times under the slider are the adjustable
            // elements for a screen reader instead, so the slider itself is for touch only.
            modifier = Modifier.clearAndSetSemantics { testTag = ShareTags.Slider },
        )
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            HandleTime("Start", "Start of the clip", range.startMs, range, enabled, onDragStart)
            Text(
                ShareText.capText(range.lengthMs), color = c.accentText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold,
                modifier = Modifier.align(Alignment.CenterVertically),
            )
            HandleTime("End", "End of the clip", range.endMs, range, enabled, onDragEnd)
        }
        NudgeRow("Start", enabled, range, { range.nudgeStart(it) }, onNudgeStart)
        NudgeRow("End", enabled, range, { range.nudgeEnd(it) }, onNudgeEnd)
    }
}


/**
 * "Start 1:40" or "End 2:10" under the slider. For a screen reader it is the handle: a slider named [description] whose
 * state is the time (not a raw number of milliseconds) and that moves when adjusted.
 */
@Composable
private fun HandleTime(label: String, description: String, valueMs: Long, range: ShareRange, enabled: Boolean, onSet: (Float) -> Unit) {
    val c = SbTheme.colors
    val steps = ((range.sliderEndMs - range.sliderStartMs) / 1000 - 1).coerceIn(0, 10_000).toInt()
    Box(
        Modifier
            .heightIn(min = 48.dp)
            .semantics(mergeDescendants = true) {
                contentDescription = description
                stateDescription = formatClock(valueMs)
                role = Role.Button
                progressBarRangeInfo = ProgressBarRangeInfo(valueMs.toFloat(), range.sliderStartMs.toFloat()..range.sliderEndMs.toFloat(), steps)
                if (enabled) setProgress { v -> onSet(v); true }
            },
        contentAlignment = Alignment.Center,
    ) { Text("$label ${formatClock(valueMs)}", color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold) }
}

@Composable
private fun NudgeRow(handle: String, enabled: Boolean, range: ShareRange, apply: (Long) -> ShareRange, onNudge: (Long) -> Unit) {
    val c = SbTheme.colors
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(handle, color = c.muted, fontSize = 13.sp, modifier = Modifier.padding(end = 4.dp).weight(1f))
        NudgeStepsMs.forEach { d ->
            val possible = enabled && apply(d) != range
            val sign = if (d < 0) "−" else "+"
            val label = "$sign${kotlin.math.abs(d) / 1000} s"
            val words = "${handle} ${if (d < 0) "earlier" else "later"} by ${secondsWords(d)}"
            Box(
                Modifier
                    .size(width = 56.dp, height = 44.dp)
                    .alpha(if (possible) 1f else 0.4f)
                    .background(c.chip, RoundedCornerShape(10.dp))
                    .clickable(enabled = possible, role = Role.Button) { onNudge(d) }
                    .semantics { contentDescription = words }
                    .testTag(ShareTags.nudge(handle.lowercase(), d)),
                contentAlignment = Alignment.Center,
            ) { Text(label, color = c.text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold) }
        }
    }
}

/**
 * A thin bar for the whole item with the window on it. Drag it, or tap, to slide the window (the selection moves with it).
 * Screen readers get a slider that moves the window by half its width.
 */
@Composable
private fun OverviewBar(range: ShareRange, enabled: Boolean, onMoveWindow: (Long) -> Unit) {
    val c = SbTheme.colors
    val density = LocalDensity.current
    val d = range.durationMs.toFloat()
    Canvas(
        Modifier
            .fillMaxWidth()
            .height(28.dp)
            .testTag(ShareTags.Overview)
            .semantics {
                contentDescription = "Visible part of the item"
                stateDescription = "From ${formatClock(range.windowStartMs)} to ${formatClock(range.sliderEndMs)} of ${formatClock(range.durationMs)}"
                setProgress { target ->
                    val max = (range.durationMs - range.windowMs).coerceAtLeast(1)
                    onMoveWindow((target * max).toLong().coerceIn(0, max))
                    true
                }
            }
            .pointerInput(range.durationMs, enabled) {
                if (!enabled) return@pointerInput
                detectHorizontalDragGestures { change, dx ->
                    change.consume()
                    val perPx = d / size.width
                    onMoveWindow(range.windowStartMs + (dx * perPx).toLong())
                }
            }
            .pointerInput(range.durationMs, enabled) {
                if (!enabled) return@pointerInput
                detectTapGestures { p ->
                    val centre = (p.x / size.width * d).toLong()
                    onMoveWindow(centre - range.windowMs / 2)
                }
            },
    ) {
        val h = with(density) { 6.dp.toPx() }
        val top = (size.height - h) / 2
        drawRoundRect(c.chip, Offset(0f, top), Size(size.width, h), androidx.compose.ui.geometry.CornerRadius(h / 2))
        val x0 = size.width * range.windowStartMs / d
        val x1 = size.width * (range.windowStartMs + range.windowMs) / d
        drawRoundRect(c.accent.copy(alpha = 0.35f), Offset(x0, top - 3), Size(x1 - x0, h + 6), androidx.compose.ui.geometry.CornerRadius(h / 2))
        val s0 = size.width * range.startMs / d
        val s1 = size.width * range.endMs / d
        drawRoundRect(c.accent, Offset(s0, top), Size((s1 - s0).coerceAtLeast(3f), h), androidx.compose.ui.geometry.CornerRadius(h / 2))
    }
}
