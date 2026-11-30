package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.graphics.Color
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** A thin progress line. [fraction] is 0..1 (played / duration). */
@Composable
fun SbProgressBar(fraction: Float, modifier: Modifier = Modifier, height: Dp = 3.dp) {
    val c = SbTheme.colors
    val f = fraction.coerceIn(0f, 1f)
    Box(
        modifier
            .fillMaxWidth()
            .height(height)
            .clip(RoundedCornerShape(height))
            .background(c.borderStrong)
            .semantics { progressBarRangeInfo = ProgressBarRangeInfo(f, 0f..1f) },
    ) {
        Box(Modifier.fillMaxHeight().fillMaxWidth(f).background(c.accent))
    }
}

/** A toggle chip ("All / Books / Music"). [selected] is the pressed state. */
@Composable
fun SbChip(label: String, selected: Boolean, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
    val c = SbTheme.colors
    val shape = RoundedCornerShape(50)
    Box(
        modifier
            .heightIn(min = 36.dp)
            .clip(shape)
            .background(if (selected) c.accent else c.chip, shape)
            .border(1.dp, if (selected) c.accent else c.border, shape)
            .selectable(selected = selected, enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 16.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(label, color = if (selected) c.onAccent else if (enabled) c.text2 else c.muted.copy(alpha = 0.6f), fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
    }
}

/**
 * Switches between a few views of one screen (Music: Overview / Artists / Songs). A pill group in Modern, underlined
 * upper-case tabs in Classic, as the mockups.
 */
@Composable
fun SbSegmentedTabs(
    options: List<String>,
    selectedIndex: Int,
    onSelect: (Int) -> Unit,
    modifier: Modifier = Modifier,
    /** For many tabs (Music has five): each is at least an equal share and as wide as its label, and the row scrolls if that is wider than the screen. */
    scrollable: Boolean = false,
) {
    val c = SbTheme.colors
    if (scrollable) {
        ScrollableTabs(options, selectedIndex, onSelect, modifier)
        return
    }
    if (SbTheme.theme == ThemeName.Classic) {
        Row(modifier.fillMaxWidth()) {
            options.forEachIndexed { i, label ->
                val on = i == selectedIndex
                Box(
                    Modifier
                        .weight(1f)
                        .heightIn(min = 48.dp)
                        .selectable(selected = on, role = Role.Tab, onClick = { onSelect(i) }),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        label.uppercase(),
                        color = if (on) c.accentText else c.muted,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        letterSpacing = 0.8.sp,
                    )
                    Box(
                        Modifier
                            .align(Alignment.BottomCenter)
                            .fillMaxWidth()
                            .height(if (on) 2.dp else 1.dp)
                            .background(if (on) c.accent else c.border),
                    )
                }
            }
        }
    } else {
        val shape = RoundedCornerShape(50)
        Row(modifier.fillMaxWidth().clip(shape).background(c.chip, shape).padding(3.dp), horizontalArrangement = Arrangement.spacedBy(2.dp)) {
            options.forEachIndexed { i, label ->
                val on = i == selectedIndex
                Box(
                    Modifier
                        .weight(1f)
                        .heightIn(min = 36.dp)
                        .clip(shape)
                        .background(if (on) c.accent else androidx.compose.ui.graphics.Color.Transparent, shape)
                        .selectable(selected = on, role = Role.Tab, onClick = { onSelect(i) }),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(label, color = if (on) c.onAccent else c.text2, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                }
            }
        }
    }
}

/** A section title with an optional text action on the right ("Recently added" / "See all"). */
@Composable
fun SbSectionHeader(
    title: String,
    modifier: Modifier = Modifier,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    val c = SbTheme.colors
    Row(
        modifier.fillMaxWidth().padding(horizontal = SbDimens.screenPadding).heightIn(min = 44.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            title,
            color = c.text,
            style = androidx.compose.material3.MaterialTheme.typography.titleMedium,
            modifier = Modifier.weight(1f, fill = false),
        )
        if (actionLabel != null && onAction != null) {
            Box(Modifier.heightIn(min = 44.dp).clickable(role = Role.Button, onClick = onAction), contentAlignment = Alignment.Center) {
                Text(actionLabel, color = c.accentText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(start = 12.dp))
            }
        }
    }
}

@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
private fun ScrollableTabs(options: List<String>, selectedIndex: Int, onSelect: (Int) -> Unit, modifier: Modifier) {
    val c = SbTheme.colors
    val google = SbTheme.theme == ThemeName.Classic
    val shape = RoundedCornerShape(50)
    val gap = if (google) 0.dp else 2.dp
    val frame = if (google) modifier.fillMaxWidth() else modifier.fillMaxWidth().clip(shape).background(c.chip, shape).padding(3.dp)
    androidx.compose.foundation.layout.BoxWithConstraints(frame) {
        val share = (maxWidth - gap * (options.size - 1)) / options.size
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(gap),
        ) {
            options.forEachIndexed { i, label ->
                val on = i == selectedIndex
                val reveal = remember { BringIntoViewRequester() }
                LaunchedEffect(on) { if (on) reveal.bringIntoView() }
                Box(
                    Modifier
                        .widthIn(min = share)
                        .heightIn(min = if (google) 48.dp else 36.dp)
                        .bringIntoViewRequester(reveal)
                        .then(if (google) Modifier else Modifier.clip(shape).background(if (on) c.accent else Color.Transparent, shape))
                        .selectable(selected = on, role = Role.Tab, onClick = { onSelect(i) })
                        .padding(horizontal = 6.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    if (google) {
                        Text(
                            label.uppercase(),
                            color = if (on) c.accentText else c.muted,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            letterSpacing = 0.4.sp,
                            maxLines = 1,
                            softWrap = false,
                        )
                        Box(
                            Modifier.align(Alignment.BottomCenter).fillMaxWidth().height(if (on) 2.dp else 1.dp)
                                .background(if (on) c.accent else c.border),
                        )
                    } else {
                        Text(label, color = if (on) c.onAccent else c.text2, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, softWrap = false)
                    }
                }
            }
        }
    }
}
