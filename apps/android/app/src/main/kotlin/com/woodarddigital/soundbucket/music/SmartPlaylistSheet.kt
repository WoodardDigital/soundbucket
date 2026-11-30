package com.woodarddigital.soundbucket.music

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.data.Online
import com.woodarddigital.soundbucket.core.data.SmartRuleDraft
import com.woodarddigital.soundbucket.core.data.SmartRuleDraft.EditorDraft
import com.woodarddigital.soundbucket.core.data.SmartRuleDraft.RuleDraft
import com.woodarddigital.soundbucket.core.data.SmartRuleDraft.ValueKind
import com.woodarddigital.soundbucket.core.data.WriteResult
import com.woodarddigital.soundbucket.core.designsystem.SbChip
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.songCount
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.SmartPreviewResponse
import com.woodarddigital.soundbucket.core.model.SmartRules
import kotlinx.coroutines.delay

/** Test tags of the smart playlist editor. */
object SmartTags {
    const val Name = "smart_name"
    const val AddRule = "smart_add_rule"
    const val Save = "smart_save"
    const val Limit = "smart_limit"
    const val Preview = "smart_preview"
    fun template(id: String) = "smart_tpl_$id"
    fun ruleValue(i: Int) = "smart_rule_${i}_value"
}

/** What the live preview shows (the web's wording). */
sealed interface PreviewState {
    data object Incomplete : PreviewState
    data object Checking : PreviewState
    data class Failed(val message: String) : PreviewState
    data class Ready(val response: SmartPreviewResponse) : PreviewState
}

/** The plain-words message for a failed preview or save. */
fun smartError(failure: Online.Failed): String = when (failure.code) {
    "name_taken" -> "You already have a playlist with that name."
    "playlist_limit" -> "You have reached the playlist limit."
    "rate_limited" -> "Too many tries. Wait a moment."
    else -> failure.message.takeIf { it.isNotBlank() && it != failure.code && !it.startsWith("http ") } ?: "Couldn't preview these rules."
}

/** Create (existing null) or edit a smart playlist's rules, with a live preview. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SmartPlaylistSheet(existing: SmartPlaylistTarget?, onDismiss: () -> Unit, onSaved: (String?) -> Unit = {}) {
    val c = SbTheme.colors
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = androidx.compose.material3.rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = c.surface2,
        contentColor = c.text,
    ) {
        SmartPlaylistContent(existing, onSaved = { onSaved(it); onDismiss() })
    }
}

/** A smart playlist being edited: its id, name and saved rules. */
data class SmartPlaylistTarget(val id: String, val name: String, val rules: SmartRules?)

@OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
@Composable
fun SmartPlaylistContent(
    existing: SmartPlaylistTarget?,
    onSaved: (String?) -> Unit,
    modifier: Modifier = Modifier,
    initialDraft: EditorDraft? = null,
    initialPreview: PreviewState? = null,
) {
    val c = SbTheme.colors
    val ui = LocalLibraryUi.current
    val libraries by remember(ui) { ui.musicLibraries }.collectAsState(emptyList())
    var draft by remember {
        mutableStateOf(
            initialDraft ?: when {
                existing?.rules != null -> SmartRuleDraft.draftFromRules(existing.name, existing.rules)
                else -> SmartRuleDraft.newDraft().copy(name = existing?.name.orEmpty())
            },
        )
    }
    var submitted by remember { mutableStateOf(false) }
    var saveError by remember { mutableStateOf<String?>(null) }
    var preview by remember { mutableStateOf(initialPreview ?: PreviewState.Incomplete) }
    val check = SmartRuleDraft.checkDraft(draft)

    // Live preview: one call 400 ms after the last edit, only for rules that are valid.
    LaunchedEffect(check.rules) {
        val rules = check.rules
        if (initialPreview != null) return@LaunchedEffect
        if (rules == null) { preview = PreviewState.Incomplete; return@LaunchedEffect }
        preview = PreviewState.Checking
        delay(400)
        preview = when (val r = ui.online.previewSmart(rules)) {
            is Online.Ok -> PreviewState.Ready(r.value)
            Online.Offline -> PreviewState.Failed("You're offline.")
            is Online.Failed -> PreviewState.Failed(smartError(r))
        }
    }

    Column(
        modifier.fillMaxWidth().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text(if (existing != null) "Edit rules" else "New smart playlist", color = c.text, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
        if (existing == null) {
            androidx.compose.foundation.layout.FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                SmartRuleDraft.TEMPLATES.forEach { t ->
                    SbChip(t.label, selected = false, onClick = { draft = SmartRuleDraft.applyTemplate(draft, t) }, modifier = Modifier.testTag(SmartTags.template(t.id)))
                }
            }
        }
        SbTextField(
            "Playlist name", draft.name, { draft = draft.copy(name = it.take(100)) }, Modifier.testTag(SmartTags.Name),
            placeholder = "Playlist name", supporting = if (submitted) check.name else null,
        )
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text("Match", color = c.text2, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                SbChip("All rules", draft.match == "all", { draft = draft.copy(match = "all") })
                SbChip("Any rule", draft.match == "any", { draft = draft.copy(match = "any") })
            }
        }
        draft.rules.forEachIndexed { i, rule ->
            SmartRuleRow(
                rule = rule, index = i, libraries = libraries,
                error = if (submitted) check.ruleErrors[i] else null,
                canRemove = draft.rules.size > 1,
                onChange = { next -> draft = draft.copy(rules = draft.rules.map { if (it.id == next.id) next else it }) },
                onRemove = { draft = draft.copy(rules = draft.rules.filterNot { it.id == rule.id }) },
            )
        }
        SbSecondaryButton(
            "Add rule", { draft = draft.copy(rules = draft.rules + SmartRuleDraft.newRule("genre")) },
            Modifier.testTag(SmartTags.AddRule), enabled = draft.rules.size < SmartRuleDraft.MAX_RULES,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.Bottom) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("Sort by", color = c.text2, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                MusicSelect("Sort by", SmartRuleDraft.SORT_FIELDS.map { it.key to it.label }, draft.sortField, { draft = draft.copy(sortField = it) })
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("Order", color = c.text2, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                MusicSelect("Order", listOf("asc" to "Ascending", "desc" to "Descending"), draft.sortOrder, { draft = draft.copy(sortOrder = it) })
            }
        }
        SbTextField(
            "Limit (songs, up to ${SmartRuleDraft.LIMIT_MAX})", draft.limit, { draft = draft.copy(limit = it.filter(Char::isDigit).take(4)) },
            Modifier.testTag(SmartTags.Limit), keyboardType = KeyboardType.Number, supporting = if (submitted) check.limit else null,
        )
        PreviewBox(check.rulesValid, preview)
        saveError?.let { Text(it, color = c.dangerText, fontSize = 13.sp) }
        SbPrimaryButton(if (existing != null) "Save rules" else "Create", {
            submitted = true
            saveError = null
            val rules = check.rules
            if (check.name != null || rules == null) return@SbPrimaryButton
            val done: (WriteResult) -> Unit = { r ->
                when (r) {
                    is WriteResult.Rejected -> saveError = r.message
                    is WriteResult.Ok -> { ui.say(if (existing != null) "Saved ${draft.name.trim()}" else "Created ${draft.name.trim()}"); onSaved(r.id) }
                }
            }
            if (existing != null) ui.write({ updateSmartPlaylist(existing.id, draft.name, rules) }, done)
            else ui.write({ createSmartPlaylist(draft.name, rules) }, done)
        }, Modifier.testTag(SmartTags.Save))
    }
}

@Composable
private fun PreviewBox(valid: Boolean, preview: PreviewState) {
    val c = SbTheme.colors
    Column(
        Modifier.fillMaxWidth().background(c.surface, RoundedCornerShape(10.dp)).border(1.dp, c.border, RoundedCornerShape(10.dp)).padding(12.dp).testTag(SmartTags.Preview),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        when {
            preview is PreviewState.Failed -> Text(preview.message, color = c.dangerText, fontSize = 13.sp)
            !valid -> Text("Finish the rules to see a preview.", color = c.muted, fontSize = 13.sp)
            preview is PreviewState.Ready -> {
                val r = preview.response
                Text(if (r.total == 0) "No songs match" else "${songCount(r.total)} match", color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                r.tracks.take(PREVIEW_ROWS).forEach { t ->
                    Text("${t.title} · ${trackArtists(t)}", color = c.text2, fontSize = 13.sp, maxLines = 1)
                }
                if (r.total > PREVIEW_ROWS) Text("and ${r.total - PREVIEW_ROWS} more", color = c.muted, fontSize = 12.sp)
            }
            else -> Text("Checking…", color = c.muted, fontSize = 13.sp)
        }
    }
}

private const val PREVIEW_ROWS = 5

/** One rule row: field, operator, the value inputs the operator needs, and a remove button. */
@Composable
fun SmartRuleRow(
    rule: RuleDraft,
    index: Int,
    libraries: List<MeLibrary>,
    error: String?,
    canRemove: Boolean,
    onChange: (RuleDraft) -> Unit,
    onRemove: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = SbTheme.colors
    val kind = SmartRuleDraft.valueKind(rule.field, rule.op)
    Column(
        modifier.fillMaxWidth().background(c.surface, RoundedCornerShape(10.dp)).border(1.dp, if (error != null) c.danger else c.border, RoundedCornerShape(10.dp)).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Rule ${index + 1}", color = c.muted, fontSize = 12.sp, modifier = Modifier.weight(1f))
            if (canRemove) {
                Box(Modifier.heightIn(min = 40.dp).clickable(role = Role.Button, onClick = onRemove).padding(horizontal = 10.dp), contentAlignment = Alignment.Center) {
                    SbIconView(SbIcon.Trash, c.muted, size = 18.dp)
                }
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            MusicSelect("Field", SmartRuleDraft.FIELDS.map { it.key to it.label }, rule.field, { onChange(SmartRuleDraft.withField(rule, it)) })
            MusicSelect(
                "Operator", SmartRuleDraft.opsFor(rule.field).map { it to (SmartRuleDraft.OP_LABELS[it] ?: it) }, rule.op,
                { onChange(rule.copy(op = it)) },
            )
        }
        when (kind) {
            ValueKind.Text -> SbTextField("Value", rule.text, { onChange(rule.copy(text = it)) }, Modifier.testTag(SmartTags.ruleValue(index)), placeholder = "Value")
            ValueKind.Number -> Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                SbTextField("Number", rule.a, { onChange(rule.copy(a = it)) }, Modifier.weight(1f).testTag(SmartTags.ruleValue(index)), placeholder = "0", keyboardType = KeyboardType.Number)
                if (rule.op == "between") SbTextField("and", rule.b, { onChange(rule.copy(b = it)) }, Modifier.weight(1f), placeholder = "0", keyboardType = KeyboardType.Number)
            }
            ValueKind.Days -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                SbTextField("Days", rule.a, { onChange(rule.copy(a = it.filter(Char::isDigit).take(4))) }, Modifier.testTag(SmartTags.ruleValue(index)), placeholder = "30", keyboardType = KeyboardType.Number)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    SmartRuleDraft.DAY_PRESETS.forEach { d -> SbChip("${d}d", rule.a == d.toString(), { onChange(rule.copy(a = d.toString())) }) }
                }
            }
            ValueKind.None -> Unit
            ValueKind.Bool -> Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                SbChip("Liked", rule.flag, { onChange(rule.copy(flag = true)) })
                SbChip("Not liked", !rule.flag, { onChange(rule.copy(flag = false)) })
            }
            ValueKind.Library -> MusicSelect("Library", listOf("" to "Pick a library") + libraries.map { it.id to it.name }, rule.text, { onChange(rule.copy(text = it)) })
            ValueKind.AlbumType -> MusicSelect("Album type", SmartRuleDraft.ALBUM_TYPES.map { it to it }, rule.text, { onChange(rule.copy(text = it)) })
        }
        error?.let { Text(it, color = c.dangerText, fontSize = 12.sp) }
    }
}
