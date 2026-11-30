package com.woodarddigital.soundbucket.player

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatClock
import com.woodarddigital.soundbucket.core.designsystem.formatDuration
import com.woodarddigital.soundbucket.core.designsystem.timeAgo
import com.woodarddigital.soundbucket.core.model.Bookmark
import com.woodarddigital.soundbucket.core.model.Chapter
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.core.player.PlayerSettings
import com.woodarddigital.soundbucket.core.player.QueueEntry
import com.woodarddigital.soundbucket.core.player.SleepMode
import com.woodarddigital.soundbucket.core.player.SleepState

/** `1.5×`, `1×`. */
fun speedLabel(speed: Float): String {
    val s = if (speed % 1f == 0f) speed.toInt().toString() else speed.toString().trimEnd('0')
    return "$s×"
}

/** The caption under the sleep button. */
fun sleepCaption(s: SleepState): String = when (val m = s.mode) {
    SleepMode.Off -> "Sleep timer"
    is SleepMode.Minutes -> "${m.minutes} min"
    SleepMode.EndOfChapter -> "End of chapter"
}

val SLEEP_CHOICES: List<Pair<String, SleepMode>> = listOf(
    "Off" to SleepMode.Off,
    "5 minutes" to SleepMode.Minutes(5),
    "10 minutes" to SleepMode.Minutes(10),
    "15 minutes" to SleepMode.Minutes(15),
    "30 minutes" to SleepMode.Minutes(30),
    "45 minutes" to SleepMode.Minutes(45),
    "60 minutes" to SleepMode.Minutes(60),
    "End of chapter" to SleepMode.EndOfChapter,
)

@Composable
private fun SheetTitle(text: String) {
    Text(text, color = SbTheme.colors.muted, fontSize = 13.sp, modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp))
}

@Composable
private fun ChoiceRow(label: String, selected: Boolean, onClick: () -> Unit) {
    val c = SbTheme.colors
    Row(
        Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable(role = Role.RadioButton, onClick = onClick).padding(horizontal = 20.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) { if (selected) SbIconView(SbIcon.Check, c.accentText, size = 22.dp) }
        Text(label, color = if (selected) c.accentText else c.text, fontSize = 16.sp, fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal)
    }
}

@Composable
fun SpeedSheetContent(current: Float, onPick: (Float) -> Unit, modifier: Modifier = Modifier) {
    Column(modifier.fillMaxWidth().navigationBarsPadding().padding(bottom = 8.dp)) {
        SheetTitle("Playback speed")
        PlayerSettings.SPEEDS.forEach { s -> ChoiceRow(speedLabel(s), kotlin.math.abs(s - current) < 0.001f) { onPick(s) } }
    }
}

@Composable
fun SleepSheetContent(current: SleepState, hasChapters: Boolean, onPick: (SleepMode) -> Unit, modifier: Modifier = Modifier) {
    Column(modifier.fillMaxWidth().navigationBarsPadding().padding(bottom = 8.dp)) {
        SheetTitle("Sleep timer")
        SLEEP_CHOICES.forEach { (label, mode) ->
            val label2 = if (mode == SleepMode.EndOfChapter && !hasChapters) "In 30 minutes (no chapters)" else label
            ChoiceRow(label2, current.mode == mode) { onPick(mode) }
        }
    }
}

@Composable
fun ChaptersSheetContent(chapters: List<Chapter>, currentIndex: Int, onPick: (Chapter) -> Unit, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    val list = rememberLazyListState()
    LaunchedEffect(currentIndex) { if (currentIndex > 2) list.scrollToItem(currentIndex - 2) }
    Column(modifier.fillMaxWidth().navigationBarsPadding()) {
        SheetTitle("Chapters")
        if (chapters.isEmpty()) {
            Text("No chapters. Use the player to seek.", color = c.muted, fontSize = 14.sp, modifier = Modifier.padding(20.dp))
        } else {
            LazyColumn(Modifier.heightIn(max = 480.dp).testTag("chapters_list"), list) {
                itemsIndexed(chapters, key = { _, ch -> ch.idx }) { i, ch ->
                    val current = i == currentIndex
                    val color = when {
                        current -> c.accentText
                        i < currentIndex -> c.muted
                        else -> c.text
                    }
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable(role = Role.Button) { onPick(ch) }.padding(horizontal = 20.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        Text("${i + 1}", color = color, fontSize = 13.sp, modifier = Modifier.size(width = 28.dp, height = 20.dp))
                        Text(ch.title.ifBlank { "Chapter ${i + 1}" }, color = color, fontSize = 15.sp, fontWeight = if (current) FontWeight.SemiBold else FontWeight.Normal, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                        Text(formatDuration(ch.endMs - ch.startMs), color = c.muted, fontSize = 12.sp)
                    }
                }
            }
        }
    }
}

/** Bookmarks of the loaded book: tap to jump, pencil to edit the note, bin to delete (the screen offers Undo). */
@Composable
fun BookmarksSheetContent(
    bookmarks: List<Bookmark>,
    chapters: List<Chapter>,
    now: Long,
    onJump: (Bookmark) -> Unit,
    onEdit: (Bookmark) -> Unit,
    onDelete: (Bookmark) -> Unit,
    onAdd: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = SbTheme.colors
    Column(modifier.fillMaxWidth().navigationBarsPadding().padding(bottom = 8.dp)) {
        SheetTitle("Bookmarks")
        if (bookmarks.isEmpty()) {
            Text("No bookmarks yet. Add one from the player.", color = c.muted, fontSize = 14.sp, modifier = Modifier.padding(horizontal = 20.dp, vertical = 12.dp))
        } else {
            LazyColumn(Modifier.heightIn(max = 400.dp).testTag("bookmarks_list")) {
                itemsIndexed(bookmarks, key = { _, b -> b.id }) { _, b ->
                    val chapter = chapters.sortedBy { it.startMs }.indexOfLast { it.startMs <= b.positionMs }.takeIf { it >= 0 }?.let { "Chapter ${it + 1} · " }.orEmpty()
                    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = 20.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f).clickable(role = Role.Button) { onJump(b) }.padding(vertical = 8.dp)) {
                            Text(b.note.ifBlank { "Bookmark" }, color = c.text, fontSize = 15.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            Text("$chapter${formatClock(b.positionMs)} · ${timeAgo(b.createdAt, now)}", color = c.muted, fontSize = 12.sp)
                        }
                        PlayerIconButton(SbIcon.Edit, "Edit bookmark", { onEdit(b) }, size = 44.dp, iconSize = 20.dp, tint = c.muted)
                        PlayerIconButton(SbIcon.Trash, "Delete bookmark", { onDelete(b) }, size = 44.dp, iconSize = 20.dp, tint = c.muted)
                    }
                }
            }
        }
        Row(
            Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable(role = Role.Button, onClick = onAdd).padding(horizontal = 20.dp).testTag("bookmark_add"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            SbIconView(SbIcon.Plus, c.accentText, size = 22.dp)
            Text("Add bookmark here", color = c.accentText, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
        }
    }
}

/** The music queue: what is playing, then up next in play order, each with remove and move buttons. */
@Composable
fun QueueSheetContent(
    queue: List<QueueEntry>,
    currentIndex: Int,
    upNext: List<QueueEntry>,
    onJump: (QueueEntry) -> Unit,
    onRemove: (QueueEntry) -> Unit,
    onMove: (from: Int, to: Int) -> Unit,
    modifier: Modifier = Modifier,
    /** Moving swaps list positions, which only matches play order when shuffle is off. */
    canReorder: Boolean = true,
    /** Adds every song of the queue to a playlist; null hides the button. */
    onAddToPlaylist: (() -> Unit)? = null,
) {
    val c = SbTheme.colors
    val now = queue.getOrNull(currentIndex)
    Column(modifier.fillMaxWidth().navigationBarsPadding()) {
        SheetTitle("Queue")
        if (onAddToPlaylist != null) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Button, onClick = onAddToPlaylist).padding(horizontal = 20.dp).testTag("queue_add_to_playlist"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                SbIconView(SbIcon.Playlist, c.accentText, size = 20.dp)
                Text("Add queue to playlist", color = c.accentText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            }
        }
        LazyColumn(Modifier.heightIn(max = 520.dp).testTag("queue_list")) {
            if (now != null) {
                item("now") { QueueRow(now, current = true, onClick = {}, onRemove = null, onUp = null, onDown = null) }
            }
            if (upNext.isNotEmpty()) item("h") { SheetTitle("Up next") }
            itemsIndexed(upNext, key = { _, e -> "q${e.index}" }) { i, e ->
                val prev = upNext.getOrNull(i - 1)
                val next = upNext.getOrNull(i + 1)
                QueueRow(
                    e, current = false, onClick = { onJump(e) }, onRemove = { onRemove(e) },
                    onUp = prev?.takeIf { canReorder }?.let { p -> { onMove(e.index, p.index) } },
                    onDown = next?.takeIf { canReorder }?.let { n -> { onMove(e.index, n.index) } },
                )
            }
            if (upNext.isEmpty()) item("empty") { Text("Nothing after this song.", color = c.muted, fontSize = 14.sp, modifier = Modifier.padding(20.dp)) }
        }
    }
}

@Composable
private fun QueueRow(e: QueueEntry, current: Boolean, onClick: () -> Unit, onRemove: (() -> Unit)?, onUp: (() -> Unit)?, onDown: (() -> Unit)?) {
    val c = SbTheme.colors
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(enabled = !current, role = Role.Button, onClick = onClick).padding(start = 16.dp, end = 0.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SbCover(e.albumId, e.coverHash, e.title, CoverSize.Thumb, Modifier.size(40.dp), RoundedCornerShape(4.dp))
        Column(Modifier.weight(1f)) {
            Text(e.title, color = if (current) c.accentText else c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(e.artist, color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (onUp != null) PlayerIconButton(SbIcon.Up, "Move up", onUp, size = 40.dp, iconSize = 18.dp, tint = c.muted)
        if (onDown != null) PlayerIconButton(SbIcon.Down, "Move down", onDown, size = 40.dp, iconSize = 18.dp, tint = c.muted)
        if (onRemove != null) PlayerIconButton(SbIcon.Close, "Remove from queue", onRemove, size = 40.dp, iconSize = 18.dp, tint = c.muted)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PlayerSheet(onDismiss: () -> Unit, content: @Composable () -> Unit) {
    val c = SbTheme.colors
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = c.surface2, contentColor = c.text) { content() }
}

/** Edit the note of a bookmark. */
@Composable
fun BookmarkNoteDialog(initial: String, onSave: (String) -> Unit, onDismiss: () -> Unit) {
    var text by remember { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Bookmark note") },
        text = { OutlinedTextField(text, { text = it.take(500) }, singleLine = false, modifier = Modifier.fillMaxWidth().testTag("bookmark_note")) },
        confirmButton = { TextButton({ onSave(text.trim()) }) { Text("Save") } },
        dismissButton = { TextButton(onDismiss) { Text("Cancel") } },
    )
}
