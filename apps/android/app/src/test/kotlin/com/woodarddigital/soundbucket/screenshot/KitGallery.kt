package com.woodarddigital.soundbucket.screenshot

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.items as gridItems
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.woodarddigital.soundbucket.core.designsystem.CoverRef
import com.woodarddigital.soundbucket.core.designsystem.SbAdaptiveGrid
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.designsystem.SbCardTile
import com.woodarddigital.soundbucket.core.designsystem.SbChip
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbErrorState
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbListRow
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbMenuItem
import com.woodarddigital.soundbucket.core.designsystem.SbMenuSheetContent
import com.woodarddigital.soundbucket.core.designsystem.SbProgressBar
import com.woodarddigital.soundbucket.core.designsystem.SbSectionHeader
import com.woodarddigital.soundbucket.core.designsystem.SbSegmentedTabs
import com.woodarddigital.soundbucket.core.designsystem.SbShelf
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.SbTile
import com.woodarddigital.soundbucket.core.designsystem.SbTopBar
import com.woodarddigital.soundbucket.core.designsystem.SbTopBarAction
import com.woodarddigital.soundbucket.core.designsystem.albumCount
import com.woodarddigital.soundbucket.core.designsystem.formatClock
import com.woodarddigital.soundbucket.core.designsystem.formatLeft
import com.woodarddigital.soundbucket.core.designsystem.songCount
import com.woodarddigital.soundbucket.core.network.CoverSize

private data class Fake(val id: String, val title: String, val subtitle: String, val progress: Float? = null)

private val fakes = listOf(
    Fake("1", "Project Hail Mary", "Audiobook - Andy Weir", 0.42f),
    Fake("2", "Kind of Blue", "Album - Miles Davis"),
    Fake("3", "The Way of Kings", "Audiobook - Brandon Sanderson", 0.8f),
    Fake("4", "Abbey Road", "Album - The Beatles"),
    Fake("5", "Hardcore History", "Podcast - Dan Carlin"),
    Fake("6", "Dune", "Audiobook - Frank Herbert", 0.05f),
)

/** First half of the gallery: top bar, covers, progress, chips, tabs, banners and the empty, error and loading states. */
@Composable
fun KitGalleryTop() {
    val c = SbTheme.colors
    Column(Modifier.fillMaxSize().background(c.bg).verticalScroll(rememberScrollState())) {
        SbTopBar("Kit gallery", onBack = {}) { SbTopBarAction(SbIcon.Search, "Search") {}; SbTopBarAction(SbIcon.More, "More") {} }
        Section("Covers (fallback tiles: thumb, large, long title, radius from theme)") {
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.Bottom) {
                SbCover("1", null, "Dune", CoverSize.Thumb, Modifier.size(56.dp))
                SbCover("2", null, "Kind of Blue", CoverSize.Thumb, Modifier.size(96.dp))
                SbCover("3", null, "The Hitchhiker's Guide to the Galaxy: a very long title", CoverSize.Full, Modifier.size(120.dp))
            }
        }
        Section("Progress") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SbProgressBar(0f); SbProgressBar(0.42f); SbProgressBar(1f)
                Text(formatLeft(6 * 3_600_000L + 12 * 60_000L) + " - " + formatClock(187_000), color = c.muted)
            }
        }
        Section("Chips and tabs") {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    SbChip("All", true, {}); SbChip("Books", false, {}); SbChip("Music", false, {})
                }
                SbSegmentedTabs(listOf("Overview", "Artists", "Songs"), 1, {})
            }
        }
        Section("Banners") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SbBanner("You're offline. Showing what's saved on this phone.", kind = SbBannerKind.Offline)
                SbBanner("Can't reach the server.", kind = SbBannerKind.Error)
                SbBanner("Server is newer than this app.")
            }
        }
        SbEmptyState("Nothing here yet", "Add a library from the admin page, then come back.")
        SbErrorState("Can't reach the server. Check your connection.", {})
        SbLoading()
    }
}

/** Second half: rows, tiles, a shelf, the adaptive grid, the menu sheet list and the icon set. */
@Composable
fun KitGalleryBottom() {
    val c = SbTheme.colors
    Column(Modifier.fillMaxSize().background(c.bg).verticalScroll(rememberScrollState())) {
        SbSectionHeader("List rows", actionLabel = "See all", onAction = {})
        fakes.take(3).forEach { f ->
            SbListRow(f.title, subtitle = f.subtitle, cover = CoverRef(f.id), trailing = { Text(songCount(12), color = c.muted) }, onClick = {})
        }
        SbSectionHeader("Continue listening")
        SbShelf {
            items(fakes) { f ->
                SbTile(f.title, CoverRef(f.id), Modifier.width(SbDimens.shelfTileWidth), f.subtitle, f.progress, onClick = {})
            }
        }
        SbSectionHeader("Recently added (grid: 2 columns on a phone)")
        Box(Modifier.height(330.dp)) {
            SbAdaptiveGrid {
                gridItems(fakes.take(4)) { f -> SbCardTile(f.title, CoverRef(f.id), subtitle = albumCount(2), progress = f.progress, onClick = {}) }
            }
        }
        SbSectionHeader("Menu sheet")
        SbMenuSheetContent(
            title = "Dune",
            items = listOf(
                SbMenuItem("Play next", SbIcon.Play) {},
                SbMenuItem("Add to playlist", SbIcon.Playlist) {},
                SbMenuItem("Download", SbIcon.Download) {},
                SbMenuItem("Remove", SbIcon.Trash, destructive = true) {},
            ),
        )
        SbSectionHeader("Icons")
        val icons = SbIcon.entries
        Column(Modifier.padding(horizontal = SbDimens.screenPadding), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            icons.chunked(8).forEach { row ->
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    row.forEach { SbIconView(it, c.text) }
                }
            }
        }
        Box(Modifier.height(24.dp))
    }
}

@Composable
private fun Section(title: String, content: @Composable () -> Unit) {
    Column(Modifier.padding(SbDimens.screenPadding), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, color = SbTheme.colors.muted, style = androidx.compose.material3.MaterialTheme.typography.labelSmall)
        content()
    }
}
