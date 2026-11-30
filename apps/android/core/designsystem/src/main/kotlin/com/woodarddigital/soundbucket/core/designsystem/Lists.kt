package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.woodarddigital.soundbucket.core.network.CoverSize

/**
 * One row of a list: an optional [cover] (or any [leading] slot), a title and subtitle, and a [trailing] slot (duration,
 * download badge, a menu button). [onLongClick] is for multi-select and context menus.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun SbListRow(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    cover: CoverRef? = null,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
    onClick: (() -> Unit)? = null,
    onLongClick: (() -> Unit)? = null,
) {
    val c = SbTheme.colors
    val click = if (onClick != null) Modifier.combinedClickable(role = Role.Button, onClick = onClick, onLongClick = onLongClick) else Modifier
    Row(
        modifier.fillMaxWidth().then(click).heightIn(min = 64.dp).padding(horizontal = SbDimens.screenPadding, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        when {
            leading != null -> leading()
            cover != null -> SbCover(cover, title, CoverSize.Thumb, Modifier.size(48.dp))
        }
        Column(Modifier.weight(1f)) {
            Text(title, color = c.text, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (subtitle != null) {
                Text(subtitle, color = c.muted, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        if (trailing != null) trailing()
    }
}

/**
 * A cover tile for grids and shelves: square cover, optional progress line under it, a two-line title and a
 * one-line subtitle. Width comes from the caller (grid cell or `Modifier.width(SbDimens.shelfTileWidth)`).
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun SbTile(
    title: String,
    cover: CoverRef,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    progress: Float? = null,
    onClick: (() -> Unit)? = null,
    onLongClick: (() -> Unit)? = null,
) {
    val c = SbTheme.colors
    val click = if (onClick != null) Modifier.combinedClickable(role = Role.Button, onClick = onClick, onLongClick = onLongClick) else Modifier
    Column(modifier.then(click), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        SbCover(cover, title, CoverSize.Thumb, Modifier.fillMaxWidth())
        if (progress != null) SbProgressBar(progress)
        Text(title, color = c.text, style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (subtitle != null) {
            Text(subtitle, color = c.muted, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** [SbTile] on a card surface (border, theme radius), for the Home shortcuts and wide cards. */
@Composable
fun SbCardTile(
    title: String,
    cover: CoverRef,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    progress: Float? = null,
    onClick: (() -> Unit)? = null,
) {
    val c = SbTheme.colors
    val shape = RoundedCornerShape(SbTheme.shape.cardRadiusDp.coerceAtLeast(2).dp)
    Box(modifier.background(c.surface, shape).border(1.dp, c.border, shape).padding(8.dp)) {
        SbTile(title, cover, Modifier.fillMaxWidth(), subtitle, progress, onClick)
    }
}
