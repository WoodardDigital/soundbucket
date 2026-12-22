package com.woodarddigital.soundbucket.shares

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.ItemDetail
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.player.trackArtists

/** True while the server has sharing on. Screens read this to decide whether to offer Share. */
@Composable
fun shareEnabled(): Boolean = LocalShareUi.current.enabled.collectAsState().value

/** The label of every Share action. */
const val ShareActionLabel = "Share a clip"

fun trackShareTarget(t: TrackSummary): ShareTarget? =
    if (t.durationMs <= 0) null else ShareTarget(ShareKind.Track, t.id, t.title, trackArtists(t), t.durationMs, t.albumId, t.coverHash)

fun bookShareTarget(d: ItemDetail): ShareTarget? {
    if (d.durationMs <= 0) return null
    val kind = if (d.kind == "sermon") ShareKind.Sermon else ShareKind.Book
    return ShareTarget(kind, d.id, d.title, d.authors.joinToString(", ") { it.name }, d.durationMs, d.id, d.coverHash)
}

/** A "Share a clip" row for a detail screen; draws nothing when sharing is off or the item has no known length. */
@Composable
fun ShareClipAction(target: ShareTarget?, modifier: Modifier = Modifier) {
    if (target == null || !shareEnabled()) return
    val ui = LocalShareUi.current
    val c = SbTheme.colors
    Row(
        modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Button) { ui.open(target) }.testTag(ShareTags.Open),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        SbIconView(SbIcon.Share, c.accentText, size = 20.dp)
        Text(ShareActionLabel, color = c.accentText, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
    }
}
