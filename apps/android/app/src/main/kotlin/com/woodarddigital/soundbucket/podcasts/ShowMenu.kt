package com.woodarddigital.soundbucket.podcasts

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.woodarddigital.soundbucket.core.data.Online
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.model.PodcastCapabilities
import com.woodarddigital.soundbucket.core.model.PodcastDetail
import com.woodarddigital.soundbucket.music.LocalLibraryUi
import com.woodarddigital.soundbucket.music.MenuEntry
import com.woodarddigital.soundbucket.music.MenuSheet
import com.woodarddigital.soundbucket.music.collectOffline
import kotlinx.coroutines.launch

/** Test tags of the show menu. */
object ShowMenuTags {
    const val More = "show_more"
    const val Refresh = "show_refresh"
    const val CopyFeed = "show_copy_feed"
    const val Website = "show_website"
    const val Clear = "show_clear_preserved"
    const val Remove = "show_remove"
    const val ChangeMode = "show_change_mode"
}

/** What the show menu does when an entry is picked; every entry asks for one so [showMenuEntries] stays plain code. */
class ShowMenuActions(
    val refresh: () -> Unit = {},
    val copyFeed: () -> Unit = {},
    val openWebsite: (String) -> Unit = {},
    val clear: () -> Unit = {},
    val remove: () -> Unit = {},
)

/**
 * The entries of the show's More menu, gated as the web gates it: Refresh now, Copy feed link, Clear saved copies and
 * Remove podcast are for people who manage the feed (the one who added it, a library admin or a server admin); Open
 * website is for everyone when the feed names one. Refresh needs the network. Empty means the menu has nothing to offer.
 */
fun showMenuEntries(show: PodcastDetail, offline: Boolean, actions: ShowMenuActions): List<MenuEntry> = buildList {
    val manage = PodcastGating.canManageMenu(show)
    if (manage) {
        add(MenuEntry("Refresh now", SbIcon.Rewind, enabled = !offline, tag = ShowMenuTags.Refresh, onClick = actions.refresh))
        add(MenuEntry("Copy feed link", SbIcon.Copy, enabled = !show.feedUrl.isNullOrBlank(), tag = ShowMenuTags.CopyFeed, onClick = actions.copyFeed))
    }
    show.siteUrl?.takeIf { it.startsWith("http") }?.let { site ->
        add(MenuEntry("Open website", SbIcon.Chevron, tag = ShowMenuTags.Website) { actions.openWebsite(site) })
    }
    if (PodcastGating.canClearPreserved(show)) {
        add(MenuEntry("Clear saved copies", SbIcon.Trash, closes = false, tag = ShowMenuTags.Clear, onClick = actions.clear))
    }
    if (manage) {
        add(MenuEntry("Remove podcast", SbIcon.Trash, destructive = true, closes = false, tag = ShowMenuTags.Remove, onClick = actions.remove))
    }
}

/**
 * The More button of a show's page and its menu ([showMenuEntries]). Refresh and Remove need the network; a 429 from the
 * server reads "Too many tries" and a 503 `podcasts_disabled` says podcasts are off. The button is not drawn when the menu
 * would be empty (a listener on a show with no website).
 */
@Composable
fun ShowMenuButton(show: PodcastDetail, capabilities: PodcastCapabilities?, onRemoved: () -> Unit, say: (String) -> Unit) {
    val ui = LocalLibraryUi.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val offline = ui.collectOffline()
    var menu by remember { mutableStateOf(false) }
    var removing by remember { mutableStateOf(false) }
    var removeBusy by remember { mutableStateOf(false) }
    var clearing by remember { mutableStateOf(false) }
    val c = com.woodarddigital.soundbucket.core.designsystem.SbTheme.colors

    val pin = com.woodarddigital.soundbucket.home.pinToHomeEntries(com.woodarddigital.soundbucket.core.model.Pin.podcast(show.id))
    val entries = showMenuEntries(
        show, offline,
        ShowMenuActions(
            refresh = {
                scope.launch {
                    when (val r = ui.online.refreshPodcast(show.id)) {
                        is Online.Ok -> say("Refreshing…")
                        Online.Offline -> say("You're offline")
                        is Online.Failed -> say(
                            if (r.status == 429) "Too many tries. Wait a moment."
                            else if (r.code == "podcasts_disabled") ADD_ERRORS.getValue("podcasts_disabled") else "Couldn't refresh. Try again.",
                        )
                    }
                }
            },
            copyFeed = { copy(context, show.feedUrl.orEmpty(), say) },
            openWebsite = { site -> runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(site)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } },
            clear = { menu = false; clearing = true },
            remove = { menu = false; removing = true },
        ),
    ).let { list -> list.filter { !it.destructive } + pin + list.filter { it.destructive } }
    if (entries.isEmpty()) return

    Box(
        Modifier.size(48.dp).clickable(role = Role.Button) { menu = true }.semantics { contentDescription = "More options" }.testTag(ShowMenuTags.More),
        contentAlignment = Alignment.Center,
    ) { com.woodarddigital.soundbucket.core.designsystem.SbIconView(SbIcon.More, c.topbarText) }

    if (menu) MenuSheet(entries, onDismiss = { menu = false }, title = show.title)
    if (clearing) {
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { clearing = false },
            containerColor = c.surface2,
            title = { androidx.compose.material3.Text("Clear saved copies?", color = c.text) },
            text = {
                androidx.compose.material3.Text(
                    "The ${show.preservedCount} copies kept on the server are marked for cleanup. They stay for a grace period first, and episodes still stream.",
                    color = c.text2,
                )
            },
            confirmButton = {
                androidx.compose.material3.TextButton(onClick = {
                    clearing = false
                    scope.launch {
                        say(
                            when (val r = ui.online.clearPreserved(show.id, includePinned = false)) {
                                is Online.Ok -> "Marked ${r.value} ${if (r.value == 1) "copy" else "copies"} for cleanup"
                                else -> podcastFailureText(r, "Couldn't clear the copies. Try again.")
                            },
                        )
                    }
                }) { androidx.compose.material3.Text("Clear", color = c.danger) }
            },
            dismissButton = { androidx.compose.material3.TextButton(onClick = { clearing = false }) { androidx.compose.material3.Text("Cancel", color = c.text2) } },
        )
    }
    if (removing) {
        RemovePodcastDialog(show, PodcastGating.canDeletePreserved(show, capabilities), removeBusy, onDismiss = { removing = false }) { deleteCopies ->
            removeBusy = true
            scope.launch {
                val r = ui.online.deletePodcast(show.id, deleteCopies)
                removeBusy = false
                if (r is Online.Ok) {
                    removing = false
                    say(if (deleteCopies) "Podcast removed" else "Podcast removed. Copies kept on the server stay there.")
                    onRemoved()
                } else {
                    say(podcastFailureText(r, "Couldn't remove that podcast. Try again."))
                }
            }
        }
    }
}

private fun copy(context: Context, text: String, say: (String) -> Unit) {
    val ok = runCatching {
        context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Feed link", text))
    }.isSuccess
    say(if (ok) "Copied" else "Couldn't copy")
}
