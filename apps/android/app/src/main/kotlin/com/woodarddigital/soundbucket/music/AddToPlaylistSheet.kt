package com.woodarddigital.soundbucket.music

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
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
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.data.WriteResult
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.songCount
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.TrackSummary

/** What is being added to a playlist (the web's `AddTarget`). */
sealed interface AddTarget {
    data class Track(val track: TrackSummary) : AddTarget
    data class Album(val id: String, val title: String) : AddTarget

    /** Several songs (a queue, a selection), added in the order given. */
    data class Tracks(val trackIds: List<String>, val label: String) : AddTarget
}

/** Test tags of the add-to-playlist sheet. */
object AddToPlaylistTags {
    const val New = "add_new_playlist"
    const val Name = "add_playlist_name"
    const val Create = "add_playlist_create"
    fun row(id: String) = "add_playlist_$id"
}

/** Playlists you can add to: manual ones (a smart playlist is rules, Liked Songs is not a playlist). */
fun addablePlaylists(all: List<PlaylistSummary>): List<PlaylistSummary> =
    all.filter { it.kind == null || it.kind == "manual" }.sortedBy { it.name.lowercase() }

/**
 * Add a song, an album or several songs to one of your playlists, or to a new one. The change is saved on the phone at once
 * and sent when there is a connection, so this works offline.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AddToPlaylistSheet(target: AddTarget, onDismiss: () -> Unit) {
    val c = SbTheme.colors
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = androidx.compose.material3.rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = c.surface2,
        contentColor = c.text,
    ) {
        AddToPlaylistContent(target, onDismiss)
    }
}

@Composable
fun AddToPlaylistContent(target: AddTarget, onDone: () -> Unit, modifier: Modifier = Modifier, startCreating: Boolean = false) {
    val c = SbTheme.colors
    val ui = LocalLibraryUi.current
    val playlists by remember(ui) { ui.playlists }.collectAsState(emptyList())
    val containing by remember(ui, target) {
        if (target is AddTarget.Track) ui.playlistsContaining(target.track.id) else kotlinx.coroutines.flow.flowOf(emptySet())
    }.collectAsState(emptySet())
    var creating by remember { mutableStateOf(startCreating) }
    var name by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }

    fun ids(): List<String> = when (target) {
        is AddTarget.Track -> listOf(target.track.id)
        is AddTarget.Tracks -> target.trackIds
        is AddTarget.Album -> emptyList()
    }
    val albumId = (target as? AddTarget.Album)?.id

    Column(modifier.fillMaxWidth().navigationBarsPadding().padding(bottom = 12.dp)) {
        Text(
            if (creating) "New playlist" else "Add to playlist",
            color = c.text, fontSize = 18.sp, fontWeight = FontWeight.SemiBold,
            modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp),
        )
        if (target is AddTarget.Tracks) Text(target.label, color = c.muted, fontSize = 13.sp, modifier = Modifier.padding(horizontal = 20.dp, vertical = 4.dp))
        if (creating) {
            Column(Modifier.padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                SbTextField("Playlist name", name, { name = it.take(100); error = null }, Modifier.testTag(AddToPlaylistTags.Name), placeholder = "Playlist name", supporting = error)
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    SbSecondaryButton("Back", { creating = false }, Modifier.weight(1f))
                    SbPrimaryButton("Create", {
                        ui.write({ createPlaylist(name, ids(), albumId) }) { r ->
                            when (r) {
                                is WriteResult.Rejected -> error = r.message
                                is WriteResult.Ok -> { ui.say("Added to ${name.trim()}"); onDone() }
                            }
                        }
                    }, Modifier.weight(1f).testTag(AddToPlaylistTags.Create), enabled = name.isNotBlank())
                }
            }
        } else {
            LazyColumn(Modifier.heightIn(max = 420.dp)) {
                item(key = "new") {
                    PickRow(
                        title = "New playlist", subtitle = null, icon = SbIcon.Plus, done = false, enabled = true,
                        modifier = Modifier.testTag(AddToPlaylistTags.New),
                    ) { creating = true }
                }
                items(addablePlaylists(playlists), key = { it.id }) { p ->
                    val already = p.id in containing || p.containsTrack == true
                    PickRow(
                        title = p.name,
                        subtitle = if (already) "Already added" else songCount(p.trackCount),
                        icon = SbIcon.Playlist, done = already, enabled = !already,
                        modifier = Modifier.testTag(AddToPlaylistTags.row(p.id)),
                    ) {
                        ui.write({ addToPlaylist(p.id, ids(), albumId) }) { ui.say("Added to ${p.name}"); onDone() }
                    }
                }
            }
        }
    }
}

@Composable
private fun PickRow(title: String, subtitle: String?, icon: SbIcon, done: Boolean, enabled: Boolean, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val c = SbTheme.colors
    Row(
        modifier.fillMaxWidth().heightIn(min = 60.dp).clickable(enabled = enabled, role = Role.Button, onClick = onClick).padding(horizontal = 20.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Box(Modifier.size(44.dp).background(c.chip, RoundedCornerShape(6.dp)), contentAlignment = Alignment.Center) { SbIconView(icon, c.text2, size = 22.dp) }
        Column(Modifier.weight(1f)) {
            Text(title, color = if (enabled) c.text else c.dim, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
            if (subtitle != null) Text(subtitle, color = c.muted, fontSize = 12.sp, maxLines = 1)
        }
        if (done) SbIconView(SbIcon.Check, c.accentText, size = 20.dp)
    }
}
