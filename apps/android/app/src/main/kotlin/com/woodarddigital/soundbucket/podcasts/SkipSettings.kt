package com.woodarddigital.soundbucket.podcasts

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.common.KitChoiceRow
import com.woodarddigital.soundbucket.common.KitSection
import com.woodarddigital.soundbucket.core.data.Online
import com.woodarddigital.soundbucket.core.data.SkipRepository
import com.woodarddigital.soundbucket.core.designsystem.SbCard
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbSectionHeader
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.SegmentCategories
import com.woodarddigital.soundbucket.core.model.SkipModes
import com.woodarddigital.soundbucket.core.model.SkipPrefsResponse
import com.woodarddigital.soundbucket.music.LocalLibraryUi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch

/** What the skip settings need: the member's modes, and the writes (which need the server). Read from [LibraryUi.skip]. */
interface SkipUi {
    /** The stored modes; null until they have been read once (the sections stay hidden until then). */
    val prefs: Flow<SkipPrefsResponse?>

    /** Reads the modes from the server when it can be reached; failures are ignored (the stored copy is used). */
    suspend fun refresh()
    suspend fun setDefault(changes: Map<String, String?>): Online<SkipPrefsResponse>
    suspend fun setShow(showId: String, changes: Map<String, String?>): Online<SkipPrefsResponse>
}

/** Previews and tests: nothing stored, so the sections do not show. */
object NoSkipUi : SkipUi {
    override val prefs: Flow<SkipPrefsResponse?> = flowOf(null)
    override suspend fun refresh() = Unit
    override suspend fun setDefault(changes: Map<String, String?>): Online<SkipPrefsResponse> = Online.Offline
    override suspend fun setShow(showId: String, changes: Map<String, String?>): Online<SkipPrefsResponse> = Online.Offline
}

class RepositorySkipUi(private val repo: SkipRepository) : SkipUi {
    override val prefs: Flow<SkipPrefsResponse?> = repo.observePrefs()
    override suspend fun refresh() { repo.refreshPrefs() }
    override suspend fun setDefault(changes: Map<String, String?>) = repo.setDefault(changes)
    override suspend fun setShow(showId: String, changes: Map<String, String?>) = repo.setShow(showId, changes)
}

object SkipTags {
    fun default(category: String) = "skip_default_$category"
    fun show(category: String) = "skip_show_$category"
}

private val modeOptions: List<Pair<String?, String>> = listOf(
    SkipModes.AUTO to "Skip automatically",
    SkipModes.BUTTON to "Skip button",
    SkipModes.OFF to "Off",
)

private fun modeLabel(mode: String?): String = when (mode) {
    SkipModes.AUTO -> "skip automatically"
    SkipModes.BUTTON -> "skip button"
    SkipModes.OFF -> "off"
    else -> ""
}

/**
 * Settings > Playback > Skipping: the default mode for each segment category (YOUTUBE-ADSKIP-SPEC 7.2). Hidden until the
 * modes have been read once. Saving needs a connection; a refusal says so.
 */
@Composable
fun SkipDefaultsSection(modifier: Modifier = Modifier) {
    val ui = LocalLibraryUi.current
    val skip = ui.skip
    val prefs by remember(skip) { skip.prefs }.collectAsState(null)
    val offline by ui.offline.collectAsState()
    val scope = rememberCoroutineScope()
    LaunchedEffect(skip) { skip.refresh() }
    val p = prefs ?: return
    KitSection("Skipping", modifier) {
        Text(
            "What to do with sponsor reads, promos, intros and outros that SoundBucket knows about. Audio is never cut; skipping only moves the position.",
            color = SbTheme.colors.muted, fontSize = 12.sp, modifier = Modifier.padding(top = 4.dp),
        )
        SegmentCategories.all.forEach { cat ->
            KitChoiceRow(
                SegmentCategories.title(cat), modeOptions, p.default[cat],
                { mode ->
                    if (mode != null) scope.launch {
                        if (skip.setDefault(mapOf(cat to mode)) !is Online.Ok) ui.say("Couldn't save. Try again when you're connected.")
                    }
                },
                enabled = !offline, tag = SkipTags.default(cat),
            )
        }
    }
}

/**
 * A show's "Skipping" card: each category either follows the member's default or is overridden for this show. Hidden until
 * the modes have been read once.
 */
@Composable
fun ShowSkipSection(showId: String, modifier: Modifier = Modifier) {
    val ui = LocalLibraryUi.current
    val skip = ui.skip
    val prefs by remember(skip) { skip.prefs }.collectAsState(null)
    val offline by ui.offline.collectAsState()
    val scope = rememberCoroutineScope()
    LaunchedEffect(skip) { skip.refresh() }
    val p = prefs ?: return
    val mine = p.shows[showId].orEmpty()
    Column(modifier) {
        SbSectionHeader("Skipping", Modifier.padding(horizontal = 0.dp))
        SbCard {
            Text("Overrides your default for this show.", color = SbTheme.colors.muted, fontSize = 12.sp, modifier = Modifier.padding(top = 4.dp))
            SegmentCategories.all.forEach { cat ->
                val options = listOf<Pair<String?, String>>(null to "Default (${modeLabel(p.default[cat])})") + modeOptions
                KitChoiceRow(
                    SegmentCategories.title(cat), options, mine[cat],
                    { mode ->
                        scope.launch {
                            // null clears the override: the show follows the member's default again.
                            if (skip.setShow(showId, mapOf(cat to mode)) !is Online.Ok) ui.say("Couldn't save. Try again when you're connected.")
                        }
                    },
                    enabled = !offline, tag = SkipTags.show(cat),
                )
            }
        }
    }
}
