package com.woodarddigital.soundbucket.home

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.common.KitConfirmDialog
import com.woodarddigital.soundbucket.common.KitTextAction
import com.woodarddigital.soundbucket.core.designsystem.SbCard
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbErrorBanner
import com.woodarddigital.soundbucket.core.designsystem.SbErrorState
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbListRow
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbMenuItem
import com.woodarddigital.soundbucket.core.designsystem.SbMenuSheet
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.HOME_MAX_LIMIT
import com.woodarddigital.soundbucket.core.model.HOME_MAX_PINS
import com.woodarddigital.soundbucket.core.model.HOME_MAX_ROWS
import com.woodarddigital.soundbucket.core.model.HOME_MAX_TITLE
import com.woodarddigital.soundbucket.core.model.HomeKinds
import com.woodarddigital.soundbucket.core.model.HomeRow
import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.music.LocalLibraryUi

/** Test tags of the Customize editor. */
object CustomizeTags {
    const val Save = "customize_save"
    const val AddRow = "customize_add_row"
    const val Reset = "customize_reset"
    const val Rows = "customize_rows"
    const val AddPin = "customize_add_pin"
}

const val CUSTOMIZE_TITLE = "Customize Home"
const val CUSTOMIZE_ROWS_FULL = "Home has $HOME_MAX_ROWS rows, the most it can hold."
const val CUSTOMIZE_PINS_FULL = "This row has $HOME_MAX_PINS items, the most it can hold."
const val CUSTOMIZE_NO_PINS = "Nothing pinned yet."
const val CUSTOMIZE_NO_MATCH = "Nothing to add. Try another search."
const val CUSTOMIZE_RESET_TEXT = "Put Home back the way it was? Your rows and pins are removed."

/** Everything a tap in the editor can do. The screenshot tests use [None]. */
data class CustomizeActions(
    val onBack: () -> Unit = {},
    val onRetry: () -> Unit = {},
    val onMoveUp: (String) -> Unit = {},
    val onMoveDown: (String) -> Unit = {},
    val onToggleHidden: (String) -> Unit = {},
    val onStepLimit: (id: String, by: Int) -> Unit = { _, _ -> },
    val onRename: (id: String, title: String) -> Unit = { _, _ -> },
    val onDeleteRow: (String) -> Unit = {},
    val onEditPins: (String) -> Unit = {},
    val onOpenAddRow: () -> Unit = {},
    val onCloseAddRow: () -> Unit = {},
    val onAddRow: (String) -> Unit = {},
    val onMovePinUp: (rowId: String, index: Int) -> Unit = { _, _ -> },
    val onMovePinDown: (rowId: String, index: Int) -> Unit = { _, _ -> },
    val onRemovePin: (rowId: String, pin: Pin) -> Unit = { _, _ -> },
    val onOpenPicker: () -> Unit = {},
    val onQuery: (String) -> Unit = {},
    val onAddPin: (PickerEntry) -> Unit = {},
    val onSave: () -> Unit = {},
    val onAskReset: () -> Unit = {},
    val onCancelReset: () -> Unit = {},
    val onReset: () -> Unit = {},
    /** Back one level inside the editor; false at the top, where the screen closes. */
    val onUp: () -> Boolean = { false },
) {
    companion object {
        val None = CustomizeActions()
    }
}

/** The Customize editor: state from [CustomizeViewModel]; after a save or reset it says so and closes. */
@Composable
fun CustomizeScreen(onBack: () -> Unit, vm: CustomizeViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    val ui = LocalLibraryUi.current
    LaunchedEffect(vm) {
        vm.done.collect {
            ui.say(it.text)
            onBack()
        }
    }
    BackHandler(enabled = state.picking || state.editingRowId != null) { vm.back() }
    CustomizeContent(
        state,
        CustomizeActions(
            onBack = onBack,
            onRetry = vm::load,
            onMoveUp = vm::moveRowUp,
            onMoveDown = vm::moveRowDown,
            onToggleHidden = vm::toggleHidden,
            onStepLimit = vm::stepLimit,
            onRename = vm::rename,
            onDeleteRow = vm::deleteRow,
            onEditPins = vm::editPins,
            onOpenAddRow = vm::openAddRow,
            onCloseAddRow = vm::closeAddRow,
            onAddRow = vm::addRow,
            onMovePinUp = vm::movePinUp,
            onMovePinDown = vm::movePinDown,
            onRemovePin = vm::removePin,
            onOpenPicker = vm::openPicker,
            onQuery = vm::setQuery,
            onAddPin = vm::addPin,
            onSave = vm::save,
            onAskReset = vm::askReset,
            onCancelReset = vm::cancelReset,
            onReset = vm::reset,
            onUp = vm::back,
        ),
    )
}

/** The editor drawn from [state] alone: no ViewModel, no Hilt. */
@Composable
fun CustomizeContent(state: CustomizeUiState, actions: CustomizeActions = CustomizeActions.None, modifier: Modifier = Modifier) {
    val editing = state.editingRow
    val title = when {
        state.picking -> "Add to row"
        editing != null -> editing.displayTitle()
        else -> CUSTOMIZE_TITLE
    }
    SbScreenScaffold(title, modifier, onBack = { if (!actions.onUp()) actions.onBack() }) {
        when (val phase = state.phase) {
            CustomizePhase.Loading -> SbLoading(Modifier.padding(top = 96.dp))
            is CustomizePhase.Failed -> SbErrorState(phase.message, actions.onRetry, Modifier.padding(top = 64.dp))
            CustomizePhase.Ready -> when {
                state.picking -> PickerView(state, actions)
                editing != null -> PinsView(state, editing, actions)
                else -> RowsView(state, actions)
            }
        }
    }
}

@Composable
private fun IconBtn(icon: SbIcon, description: String, enabled: Boolean = true, onClick: () -> Unit) {
    Box(
        Modifier
            .size(44.dp)
            .alpha(if (enabled) 1f else 0.35f)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) { SbIconView(icon, SbTheme.colors.text, size = 20.dp) }
}

@Composable
private fun RowsView(state: CustomizeUiState, actions: CustomizeActions) {
    val draft = state.draft
    var renaming by remember { mutableStateOf<HomeRow?>(null) }
    var newName by remember { mutableStateOf("") }
    Column(Modifier.fillMaxSize()) {
        LazyColumn(
            Modifier.weight(1f).testTag(CustomizeTags.Rows),
            contentPadding = PaddingValues(horizontal = SbDimens.screenPadding, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            state.error?.let { msg -> item(key = "error") { SbErrorBanner(msg) } }
            itemsIndexed(draft.rows, key = { _, r -> r.id }) { i, row ->
                RowCard(
                    row, first = i == 0, last = i == draft.rows.lastIndex, actions,
                    onRename = { renaming = row; newName = row.title.orEmpty() },
                )
            }
            item(key = "add") {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    SbSecondaryButton("Add row", actions.onOpenAddRow, Modifier.testTag(CustomizeTags.AddRow), enabled = draft.canAddRow())
                    if (!draft.canAddRow()) Text(CUSTOMIZE_ROWS_FULL, color = SbTheme.colors.muted, fontSize = 12.sp)
                    KitTextAction("Reset to default", actions.onAskReset, Modifier.testTag(CustomizeTags.Reset), danger = true)
                }
            }
        }
        Box(Modifier.fillMaxWidth().padding(horizontal = SbDimens.screenPadding, vertical = 10.dp)) {
            SbPrimaryButton("Save", actions.onSave, Modifier.testTag(CustomizeTags.Save), enabled = state.dirty, loading = state.saving)
        }
    }
    if (state.addingRow) {
        SbMenuSheet(
            HomeKinds.all.map { kind -> SbMenuItem(HomeKinds.label(kind), if (kind == HomeKinds.PINNED) SbIcon.Bookmark else SbIcon.Plus) { actions.onAddRow(kind) } },
            onDismiss = actions.onCloseAddRow,
            title = "Add a row",
        )
    }
    renaming?.let { row ->
        KitConfirmDialog(
            title = "Rename row",
            text = "Leave it empty to use \"${HomeKinds.defaultTitle(row.kind)}\".",
            confirmLabel = "Rename",
            onConfirm = { actions.onRename(row.id, newName); renaming = null },
            onDismiss = { renaming = null },
            body = {
                SbTextField("Name", newName, { newName = it.take(HOME_MAX_TITLE) }, placeholder = HomeKinds.defaultTitle(row.kind))
            },
        )
    }
    if (state.confirmReset) {
        KitConfirmDialog(
            title = "Reset Home?",
            text = CUSTOMIZE_RESET_TEXT,
            confirmLabel = "Reset",
            onConfirm = actions.onReset,
            onDismiss = actions.onCancelReset,
            destructive = true,
        )
    }
}

@Composable
private fun RowCard(row: HomeRow, first: Boolean, last: Boolean, actions: CustomizeActions, onRename: () -> Unit) {
    val c = SbTheme.colors
    val name = row.displayTitle()
    SbCard(Modifier.alpha(if (row.hidden == true) 0.6f else 1f)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f).clickable(role = Role.Button, onClick = onRename).padding(vertical = 4.dp)) {
                Text(name, color = c.text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(HomeKinds.label(row.kind), color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            IconBtn(SbIcon.Up, "Move $name up", enabled = !first) { actions.onMoveUp(row.id) }
            IconBtn(SbIcon.Down, "Move $name down", enabled = !last) { actions.onMoveDown(row.id) }
        }
        Row(Modifier.padding(top = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            val hidden = row.hidden == true
            Row(
                Modifier
                    .clip(RoundedCornerShape(50))
                    .clickable(role = Role.Button) { actions.onToggleHidden(row.id) }
                    .semantics { contentDescription = "${if (hidden) "Show" else "Hide"} $name" }
                    .padding(horizontal = 10.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                SbIconView(if (hidden) SbIcon.EyeOff else SbIcon.Eye, if (hidden) c.muted else c.accentText, size = 18.dp)
                Text(if (hidden) "Hidden" else "Shown", color = if (hidden) c.muted else c.accentText, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            }
            Box(Modifier.weight(1f))
            if (row.kind != HomeKinds.PINNED) {
                val limit = row.effectiveLimit()
                IconBtn(SbIcon.Down, "Fewer items in $name", enabled = limit > 1) { actions.onStepLimit(row.id, -1) }
                Text(
                    limit.toString(), color = c.text, fontSize = 15.sp, fontWeight = FontWeight.Bold,
                    modifier = Modifier.width(28.dp).semantics { contentDescription = "Items in $name: $limit" },
                    textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                )
                IconBtn(SbIcon.Up, "More items in $name", enabled = limit < HOME_MAX_LIMIT) { actions.onStepLimit(row.id, 1) }
            } else {
                KitTextAction("Pins (${row.pins.orEmpty().size})", { actions.onEditPins(row.id) })
                IconBtn(SbIcon.Trash, "Delete $name") { actions.onDeleteRow(row.id) }
            }
        }
    }
}

@Composable
private fun PinsView(state: CustomizeUiState, row: HomeRow, actions: CustomizeActions) {
    val pins = row.pins.orEmpty()
    Column(Modifier.fillMaxSize()) {
        LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(vertical = 8.dp)) {
            state.error?.let { msg -> item(key = "error") { Box(Modifier.padding(horizontal = SbDimens.screenPadding)) { SbErrorBanner(msg) } } }
            if (pins.isEmpty()) item(key = "none") { Text(CUSTOMIZE_NO_PINS, color = SbTheme.colors.muted, modifier = Modifier.padding(SbDimens.screenPadding)) }
            itemsIndexed(pins, key = { _, p -> p.key }) { i, p ->
                val label = state.label(p)
                SbListRow(
                    label,
                    subtitle = p.fallbackKind(),
                    trailing = {
                        IconBtn(SbIcon.Up, "Move $label up", enabled = i > 0) { actions.onMovePinUp(row.id, i) }
                        IconBtn(SbIcon.Down, "Move $label down", enabled = i < pins.lastIndex) { actions.onMovePinDown(row.id, i) }
                        IconBtn(SbIcon.Trash, "Remove $label") { actions.onRemovePin(row.id, p) }
                    },
                )
            }
        }
        Column(Modifier.fillMaxWidth().padding(horizontal = SbDimens.screenPadding, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            SbSecondaryButton("Add", actions.onOpenPicker, Modifier.testTag(CustomizeTags.AddPin), enabled = pins.size < HOME_MAX_PINS)
            if (pins.size >= HOME_MAX_PINS) Text(CUSTOMIZE_PINS_FULL, color = SbTheme.colors.muted, fontSize = 12.sp)
        }
    }
}

/** "Book", "Album", "Screen": what kind of thing a pin is. */
private fun Pin.fallbackKind(): String = when (type) {
    "liked" -> "Playlist"
    "view" -> "Screen"
    else -> type.replaceFirstChar { it.uppercase() }
}

@Composable
private fun PickerView(state: CustomizeUiState, actions: CustomizeActions) {
    val entries = state.entries
    val full = state.editingRow?.pins.orEmpty().size >= HOME_MAX_PINS
    Column(Modifier.fillMaxSize()) {
        Box(Modifier.padding(horizontal = SbDimens.screenPadding, vertical = 10.dp)) {
            SbTextField("Search", state.query, actions.onQuery, placeholder = "Books, music, podcasts, libraries")
        }
        LazyColumn(Modifier.fillMaxSize().background(SbTheme.colors.bg), contentPadding = PaddingValues(bottom = 24.dp)) {
            if (entries.isEmpty()) item(key = "none") { Text(CUSTOMIZE_NO_MATCH, color = SbTheme.colors.muted, modifier = Modifier.padding(SbDimens.screenPadding)) }
            items(entries, key = { it.pin.key }) { e ->
                SbListRow(
                    e.label,
                    subtitle = e.sub,
                    trailing = { KitTextAction("Add", { actions.onAddPin(e) }, Modifier.semantics { contentDescription = "Add ${e.label}" }, enabled = !full) },
                )
            }
        }
    }
}
