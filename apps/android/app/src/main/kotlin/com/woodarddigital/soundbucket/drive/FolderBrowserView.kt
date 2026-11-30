package com.woodarddigital.soundbucket.drive

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.DriveFolderEntry

/** What the folder browser can ask for; the defaults do nothing (screenshots). */
class FolderBrowserActions(
    val onTab: (BrowseTab) -> Unit = {},
    val onOpen: (DriveFolderEntry) -> Unit = {},
    val onCrumb: (Int) -> Unit = {},
    val onMore: () -> Unit = {},
    val onRetry: () -> Unit = {},
    val onUse: () -> Unit = {},
)

/**
 * The folder step's browser (DRIVE-SIGNIN-SPEC S3, the web's `FolderBrowser.svelte`): two tabs, a tappable path, the
 * folders of the level being viewed, "Load more", and "Use this folder" for that level. Drawn as a plain column (it
 * sits in the wizard's scrolling column); every target is at least 48 dp.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FolderBrowser(state: FolderBrowserState, mode: String?, checking: Boolean, actions: FolderBrowserActions, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        // Tabs
        val tabs = if (state.sharedAvailable) listOf(BrowseTab.My, BrowseTab.Shared) else listOf(BrowseTab.My)
        val shape = RoundedCornerShape(12.dp)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            tabs.forEach { t ->
                val on = t == state.tab
                Box(
                    Modifier.weight(1f).heightIn(min = 48.dp).clip(shape).background(if (on) c.accent else c.chip, shape)
                        .selectable(selected = on, role = Role.Tab, onClick = { actions.onTab(t) })
                        .testTag(DriveTags.browseTab(t)).padding(horizontal = 10.dp),
                    contentAlignment = Alignment.Center,
                ) { Text(tabLabel(t, mode), color = if (on) c.onAccent else c.text2, fontSize = 14.sp, fontWeight = FontWeight.SemiBold) }
            }
        }

        // Path
        FlowRow(Modifier.fillMaxWidth().semantics { contentDescription = "Folder path" }, verticalArrangement = Arrangement.Center) {
            state.crumbs.forEachIndexed { i, crumb ->
                if (i > 0) Text("›", color = c.muted, fontSize = 14.sp, modifier = Modifier.align(Alignment.CenterVertically).padding(horizontal = 2.dp))
                val last = i == state.crumbs.lastIndex
                Box(
                    Modifier.heightIn(min = 48.dp)
                        .then(
                            if (last) Modifier.semantics { stateDescription = "Current folder" }
                            else Modifier.clickable(role = Role.Button, onClickLabel = "Go back to ${crumb.name}") { actions.onCrumb(i) },
                        )
                        .testTag(DriveTags.crumb(i)).padding(horizontal = 6.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    Text(
                        crumb.name, color = if (last) c.text else c.accentText, fontSize = 14.sp,
                        fontWeight = if (last) FontWeight.SemiBold else FontWeight.Medium,
                    )
                }
            }
        }

        // The level's name; a polite live region, so TalkBack says "Loading folders", then how many there are.
        val announce = when {
            state.loading -> "Loading folders"
            state.loaded -> "${state.entries.size} folders"
            else -> ""
        }
        Text(
            state.current.name, color = c.text, fontSize = 17.sp, fontWeight = FontWeight.Bold,
            modifier = Modifier.semantics { heading(); liveRegion = LiveRegionMode.Polite; stateDescription = announce },
        )

        val error = state.error
        when {
            error != null -> {
                SbBanner(error, kind = SbBannerKind.Error)
                SbSecondaryButton("Try again", actions.onRetry, Modifier.testTag(DriveTags.BrowseRetry))
            }
            state.loading -> Text("Loading…", color = c.muted, fontSize = 13.sp)
            state.entries.isEmpty() && state.loaded -> Text(emptyFolderText(state), color = c.muted, fontSize = 13.sp, lineHeight = 19.sp)
            else -> {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    state.entries.forEach { e -> FolderRow(e, { actions.onOpen(e) }) }
                }
                if (state.nextPageToken != null) {
                    SbSecondaryButton(if (state.loadingMore) "Loading…" else "Load more", actions.onMore, Modifier.testTag(DriveTags.BrowseMore), enabled = !state.loadingMore)
                }
            }
        }

        Column(Modifier.padding(top = 6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            SbPrimaryButton(
                "Use this folder", actions.onUse, Modifier.testTag(DriveTags.BrowseUse),
                enabled = state.usable && !state.loading && !checking, loading = checking,
            )
            if (!state.usable) Text("Open the folder that holds your audio.", color = c.muted, fontSize = 13.sp)
        }
    }
}

@Composable
private fun FolderRow(entry: DriveFolderEntry, onClick: () -> Unit) {
    val c = SbTheme.colors
    val shape = RoundedCornerShape(12.dp)
    val drive = entry.kind == "shared_drive"
    Row(
        Modifier.fillMaxWidth().heightIn(min = 52.dp).clip(shape).background(c.surface2, shape)
            .clickable(role = Role.Button, onClickLabel = "Open", onClick = onClick)
            .testTag(DriveTags.browseRow(entry.id)).padding(horizontal = 14.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text(entry.name.ifBlank { "Untitled folder" }, color = c.text, fontSize = 15.sp)
            if (drive) Text("Shared drive", color = c.muted, fontSize = 12.sp)
        }
        SbIconView(SbIcon.Chevron, c.muted, size = 18.dp)
    }
}
