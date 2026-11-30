package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyGridScope
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** Window width buckets: phone, tablet or foldable, desktop-size. Compose has no common lower bound on them, so they are ours. */
enum class SbWidthClass {
    Compact,
    Medium,
    Expanded;

    companion object {
        /** Compact under 600 dp, Medium under 840 dp, else Expanded (the Material breakpoints). */
        fun of(widthDp: Int): SbWidthClass = when {
            widthDp < 600 -> Compact
            widthDp < 840 -> Medium
            else -> Expanded
        }
    }
}

/** The current window width bucket. Tests change it through the Robolectric qualifiers or by providing [LocalSbWidthClass]. */
val LocalSbWidthClass = staticCompositionLocalOf<SbWidthClass?> { null }

@Composable
fun rememberSbWidthClass(): SbWidthClass =
    LocalSbWidthClass.current ?: SbWidthClass.of(LocalConfiguration.current.screenWidthDp)

/** Columns of a cover grid: 2 on a phone, 3 on a tablet, 4 on a desktop-size window (feature inventory, "Home"). */
fun gridColumns(widthClass: SbWidthClass): Int = when (widthClass) {
    SbWidthClass.Compact -> 2
    SbWidthClass.Medium -> 3
    SbWidthClass.Expanded -> 4
}

/** Screen edge padding and the gap between tiles. */
object SbDimens {
    val screenPadding: Dp = 16.dp
    val gap: Dp = 12.dp
    val shelfTileWidth: Dp = 140.dp
}

/** A vertically scrolling grid of tiles, 2 / 3 / 4 columns by window width. Put [SbTile]s in it. */
@Composable
fun SbAdaptiveGrid(
    modifier: Modifier = Modifier,
    contentPadding: PaddingValues = PaddingValues(SbDimens.screenPadding),
    content: LazyGridScope.() -> Unit,
) {
    LazyVerticalGrid(
        columns = GridCells.Fixed(gridColumns(rememberSbWidthClass())),
        modifier = modifier,
        contentPadding = contentPadding,
        horizontalArrangement = Arrangement.spacedBy(SbDimens.gap),
        verticalArrangement = Arrangement.spacedBy(SbDimens.gap),
        content = content,
    )
}

/** A horizontal strip of tiles. Give each tile `Modifier.width(SbDimens.shelfTileWidth)`. */
@Composable
fun SbShelf(
    modifier: Modifier = Modifier,
    contentPadding: PaddingValues = PaddingValues(horizontal = SbDimens.screenPadding),
    content: LazyListScope.() -> Unit,
) {
    LazyRow(
        modifier = modifier,
        contentPadding = contentPadding,
        horizontalArrangement = Arrangement.spacedBy(SbDimens.gap),
        content = content,
    )
}
