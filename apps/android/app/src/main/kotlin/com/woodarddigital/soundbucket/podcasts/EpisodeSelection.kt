package com.woodarddigital.soundbucket.podcasts

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbTheme

object EpisodeSelectionText {
    const val MarkPlayed = "Mark played"
    const val MarkUnplayed = "Mark unplayed"
    const val RemoveFromHome = "Remove from Home"
    const val SelectAll = "Select all"
    const val Select = "Select"
    const val Cancel = "Cancel selection"

    fun count(n: Int): String = "$n selected"
}

object EpisodeSelectionTags {
    const val Bar = "episode_selection_bar"
}

/**
 * Picked episode ids while selecting, or null when not selecting. Long-press a row (or Select) starts it with that row;
 * back, the close button or an action ends it. Survives rotation.
 */
@Composable
fun rememberEpisodeSelection(initial: Set<String>? = null): MutableState<Set<String>?> =
    rememberSaveable(saver = selectionSaver) { mutableStateOf(initial) }

private val selectionSaver = androidx.compose.runtime.saveable.Saver<MutableState<Set<String>?>, ArrayList<String>>(
    save = { s -> s.value?.let { ArrayList(it) } },
    restore = { mutableStateOf(it.toSet()) },
)

/** Adds or removes [id]; leaving nothing picked keeps the mode open, so Select all is still a tap away. */
fun MutableState<Set<String>?>.toggle(id: String) {
    val now = value ?: emptySet()
    value = if (id in now) now - id else now + id
}

/**
 * The contextual bar while episodes are selected: close, "N selected", Select all, then the bulk actions. The actions
 * are words, not icons, so they read plainly to someone who rarely opens the app. [onRemoveFromHome] only on Home.
 */
@Composable
fun EpisodeSelectionBar(
    count: Int,
    total: Int,
    onClose: () -> Unit,
    onSelectAll: () -> Unit,
    onPlayed: () -> Unit,
    onUnplayed: () -> Unit,
    modifier: Modifier = Modifier,
    onRemoveFromHome: (() -> Unit)? = null,
) {
    val c = SbTheme.colors
    Column(modifier.fillMaxWidth().background(c.surface2).testTag(EpisodeSelectionTags.Bar)) {
        Row(
            Modifier.fillMaxWidth().padding(start = 4.dp, end = SbDimens.screenPadding),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                Modifier.size(48.dp).clickable(role = Role.Button, onClick = onClose).semantics { contentDescription = EpisodeSelectionText.Cancel },
                contentAlignment = Alignment.Center,
            ) { SbIconView(SbIcon.Close, c.text, size = 22.dp) }
            Text(EpisodeSelectionText.count(count), color = c.text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            if (count < total) BarButton(EpisodeSelectionText.SelectAll, enabled = true, onClick = onSelectAll)
        }
        // Wraps instead of scrolling, so every action is in view on a narrow phone.
        FlowRow(
            Modifier.fillMaxWidth().padding(horizontal = SbDimens.screenPadding).padding(bottom = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            val any = count > 0
            BarButton(EpisodeSelectionText.MarkPlayed, any, onPlayed, outlined = true)
            BarButton(EpisodeSelectionText.MarkUnplayed, any, onUnplayed, outlined = true)
            if (onRemoveFromHome != null) BarButton(EpisodeSelectionText.RemoveFromHome, any, onRemoveFromHome, outlined = true)
        }
    }
}

@Composable
private fun BarButton(label: String, enabled: Boolean, onClick: () -> Unit, outlined: Boolean = false) {
    val c = SbTheme.colors
    val shape = RoundedCornerShape(18.dp)
    val color = if (enabled) c.accentText else c.dim
    Box(
        Modifier
            .heightIn(min = 40.dp)
            .clip(shape)
            .then(if (outlined) Modifier.border(1.dp, c.border, shape) else Modifier)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 14.dp),
        contentAlignment = Alignment.Center,
    ) { Text(label, color = color, fontSize = 14.sp, fontWeight = FontWeight.SemiBold) }
}

/** "Marked as played", or "Marked 3 as played". */
fun markedText(count: Int, played: Boolean): String {
    val what = if (played) "played" else "unplayed"
    return if (count == 1) "Marked as $what" else "Marked $count as $what"
}

/** The round check at the start of a row while selecting. */
@Composable
fun SelectMark(selected: Boolean, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    Box(
        modifier
            .size(24.dp)
            .clip(CircleShape)
            .then(if (selected) Modifier.background(c.accent, CircleShape) else Modifier.border(2.dp, c.muted, CircleShape)),
        contentAlignment = Alignment.Center,
    ) { if (selected) SbIconView(SbIcon.Check, c.onAccent, size = 16.dp) }
}
