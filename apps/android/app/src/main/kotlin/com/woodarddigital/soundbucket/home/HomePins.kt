package com.woodarddigital.soundbucket.home

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import com.woodarddigital.soundbucket.core.data.HomeLayoutRepository
import com.woodarddigital.soundbucket.core.data.isPinned
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.core.network.managementMessage
import com.woodarddigital.soundbucket.music.AppLibraryUi
import com.woodarddigital.soundbucket.music.MenuEntry
import com.woodarddigital.soundbucket.music.MenuSheet
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

const val HOME_PINNED = "Pinned to Home"
const val HOME_UNPINNED = "Unpinned from Home"
const val PIN_TO_HOME = "Pin to Home"
const val UNPIN_FROM_HOME = "Unpin from Home"

/** Test tags of the Pin to Home menu. */
object PinToHomeTags {
    const val More = "pin_more"
    const val Entry = "pin_to_home"
}

/**
 * Pin to Home for the screens of a book, podcast, album, artist, genre, playlist or Liked songs. A screen reads it from
 * [LocalHomePins] (as the music screens read `LocalLibraryUi`), so no view model changes and tests supply a fake. What
 * is pinned comes from the last `GET /api/home/layout`; the screen asks for a fresh one when it opens.
 */
interface HomePins {
    /** False in previews and tests that do not provide one: the screens then draw no entry. */
    val available: Boolean

    /** Whether [pin] is in a pinned row of the layout the server last sent. */
    fun pinned(pin: Pin): Flow<Boolean>

    /** Reads the layout again (offline it keeps what it had). */
    fun refresh()

    /** Pins [pin], or unpins it when it is pinned, and says what happened. */
    fun toggle(pin: Pin)
}

object NoHomePins : HomePins {
    override val available = false
    override fun pinned(pin: Pin): Flow<Boolean> = flowOf(false)
    override fun refresh() = Unit
    override fun toggle(pin: Pin) = Unit
}

val LocalHomePins = staticCompositionLocalOf<HomePins> { NoHomePins }

/** The real one. Pin and Unpin go to the server (no queue), so offline they say so. */
@Singleton
class AppHomePins internal constructor(
    private val layouts: HomeLayoutRepository,
    private val say: (String) -> Unit,
    private val scope: CoroutineScope,
) : HomePins {
    @Inject constructor(layouts: HomeLayoutRepository, ui: AppLibraryUi) :
        this(layouts, ui::say, CoroutineScope(SupervisorJob() + Dispatchers.Default))

    override val available = true

    override fun pinned(pin: Pin): Flow<Boolean> =
        layouts.layout.map { it?.layout?.isPinned(pin) == true }.distinctUntilChanged()

    override fun refresh() {
        scope.launch {
            try {
                layouts.load(force = true)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Offline or an older server: the menu keeps what it knew, and Pin reports the failure.
            }
        }
    }

    override fun toggle(pin: Pin) {
        scope.launch {
            val wasPinned = layouts.layout.value?.layout?.isPinned(pin) == true
            try {
                if (wasPinned) layouts.unpin(pin) else layouts.pin(pin)
                say(if (wasPinned) HOME_UNPINNED else HOME_PINNED)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                say(e.managementMessage())
            }
        }
    }
}

/** Hands the singleton [AppHomePins] to the shell (a view model so Hilt builds it). */
@HiltViewModel
class HomePinsViewModel @Inject constructor(val pins: AppHomePins) : ViewModel()

/** What a screen's menu shows for one thing: the entry text flips between Pin and Unpin. */
class PinToHome(val pinned: Boolean, val onToggle: () -> Unit) {
    val label: String get() = if (pinned) UNPIN_FROM_HOME else PIN_TO_HOME
}

/** The Pin to Home state of [pin], or null when this build has none (previews, screenshot tests). */
@Composable
fun rememberPinToHome(pin: Pin?): PinToHome? {
    val pins = LocalHomePins.current
    if (pin == null || !pins.available) return null
    LaunchedEffect(pins, pin.key) { pins.refresh() }
    val pinned by remember(pins, pin.key) { pins.pinned(pin) }.collectAsState(false)
    return PinToHome(pinned) { pins.toggle(pin) }
}

/** The menu entry for [pin]: empty when there is nothing to offer, so callers can add it to any list of entries. */
@Composable
fun pinToHomeEntries(pin: Pin?): List<MenuEntry> {
    val p = rememberPinToHome(pin) ?: return emptyList()
    return listOf(MenuEntry(p.label, SbIcon.Bookmark, tag = PinToHomeTags.Entry, onClick = p.onToggle))
}

/**
 * A More button for a screen's top bar with one entry, Pin to Home (or Unpin from Home). For the album, artist, genre
 * and Liked songs screens, which have no menu of their own. Draws nothing without Home pins.
 */
@Composable
fun PinToHomeMoreButton(pin: Pin?, title: String, modifier: Modifier = Modifier, extra: List<MenuEntry> = emptyList()) {
    val entries = extra + pinToHomeEntries(pin)
    if (entries.isEmpty()) return
    var open by remember { mutableStateOf(false) }
    Box(
        modifier
            .size(48.dp)
            .clickable(role = Role.Button) { open = true }
            .semantics { contentDescription = "More options" }
            .testTag(PinToHomeTags.More),
        contentAlignment = Alignment.Center,
    ) { SbIconView(SbIcon.More, SbTheme.colors.topbarText) }
    if (open) MenuSheet(entries, onDismiss = { open = false }, title = title)
}
