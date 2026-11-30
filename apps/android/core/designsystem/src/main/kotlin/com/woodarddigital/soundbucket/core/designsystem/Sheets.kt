package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** One entry of a menu sheet. [destructive] draws it in the danger colour. */
data class SbMenuItem(val label: String, val icon: SbIcon? = null, val destructive: Boolean = false, val onClick: () -> Unit)

/** The list inside a [SbMenuSheet]; split out so it can be drawn without a window (screenshots, previews). */
@Composable
fun SbMenuSheetContent(items: List<SbMenuItem>, modifier: Modifier = Modifier, title: String? = null) {
    val c = SbTheme.colors
    Column(modifier.fillMaxWidth().navigationBarsPadding().padding(bottom = 8.dp)) {
        if (title != null) {
            Text(title, color = c.muted, fontSize = 13.sp, modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp))
        }
        items.forEach { item ->
            Row(
                Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable(role = Role.Button, onClick = item.onClick).padding(horizontal = 20.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                val tint = if (item.destructive) c.danger else c.text
                if (item.icon != null) SbIconView(item.icon, tint, size = 22.dp)
                Text(item.label, color = tint, fontSize = 16.sp)
            }
        }
    }
}

/** A modal bottom sheet with a list of actions (long-press menus, overflow buttons). Dismisses itself after a pick. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SbMenuSheet(items: List<SbMenuItem>, onDismiss: () -> Unit, title: String? = null) {
    val c = SbTheme.colors
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = c.surface2, contentColor = c.text) {
        SbMenuSheetContent(items.map { it.copy(onClick = { it.onClick(); onDismiss() }) }, title = title)
    }
}
