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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.data.Online
import com.woodarddigital.soundbucket.core.data.WriteResult
import com.woodarddigital.soundbucket.core.designsystem.CoverRef
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ArtistRef
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.network.CoverSize
import kotlinx.coroutines.delay

/** Test tags of the playlist sheets. */
object PlaylistTags {
    const val Name = "playlist_name"
    const val Save = "playlist_save"
    const val CoverSearch = "cover_search"
    const val CoverDefault = "cover_default"
    fun cover(albumId: String) = "cover_$albumId"
}

/** Name a new playlist or rename one. The name is checked against your other playlists before anything is queued. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PlaylistNameDialog(title: String, initial: String, confirm: String, onDismiss: () -> Unit, onSubmit: (String, (String) -> Unit) -> Unit) {
    val c = SbTheme.colors
    var name by remember { mutableStateOf(initial) }
    var error by remember { mutableStateOf<String?>(null) }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = androidx.compose.material3.rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = c.surface2,
        contentColor = c.text,
    ) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 20.dp).padding(bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(title, color = c.text, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            SbTextField("Playlist name", name, { name = it.take(100); error = null }, Modifier.testTag(PlaylistTags.Name), placeholder = "Playlist name", supporting = error)
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                SbSecondaryButton("Cancel", onDismiss, Modifier.weight(1f))
                SbPrimaryButton(confirm, { onSubmit(name) { error = it } }, Modifier.weight(1f).testTag(PlaylistTags.Save), enabled = name.isNotBlank())
            }
        }
    }
}

/** `"<name>" will be deleted. The songs stay in your library.` with Delete and Cancel. */
@Composable
fun DeletePlaylistDialog(name: String, onDismiss: () -> Unit, onConfirm: () -> Unit) {
    val c = SbTheme.colors
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = c.surface2,
        title = { Text("Delete playlist?", color = c.text) },
        text = { Text("\"$name\" will be deleted. The songs stay in your library.", color = c.text2) },
        confirmButton = { TextButton(onClick = onConfirm, modifier = Modifier.testTag("delete_confirm")) { Text("Delete", color = c.danger) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel", color = c.text2) } },
    )
}

/** Distinct albums of [tracks] that have art, in playlist order: the covers a playlist offers first. */
fun coverCandidates(tracks: List<TrackSummary>): List<AlbumSummary> {
    val seen = HashSet<String>()
    return tracks.mapNotNull { t ->
        if (t.coverHash.isNullOrEmpty() || !seen.add(t.albumId)) null
        else AlbumSummary(id = t.albumId, libraryId = t.libraryId, title = t.albumTitle, albumArtist = t.albumArtist, coverHash = t.coverHash)
    }
}

/** Choose any album's artwork as the playlist's cover (or go back to the default). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PlaylistCoverSheet(playlistId: String, coverAlbumId: String?, tracks: List<TrackSummary>, onDismiss: () -> Unit) {
    val c = SbTheme.colors
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = androidx.compose.material3.rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = c.surface2,
        contentColor = c.text,
    ) {
        PlaylistCoverContent(playlistId, coverAlbumId, tracks, onDismiss)
    }
}

@Composable
fun PlaylistCoverContent(playlistId: String, coverAlbumId: String?, tracks: List<TrackSummary>, onDone: () -> Unit, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    val ui = LocalLibraryUi.current
    var text by remember { mutableStateOf("") }
    var results by remember { mutableStateOf<List<AlbumSummary>>(emptyList()) }
    var searching by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val query = text.trim()
    LaunchedEffect(query) {
        failed = false
        if (query.isEmpty()) { results = emptyList(); searching = false; return@LaunchedEffect }
        searching = true
        delay(250)
        when (val r = ui.online.searchAlbums(query)) {
            is Online.Ok -> results = r.value.filter { !it.coverHash.isNullOrEmpty() }
            else -> { results = emptyList(); failed = true }
        }
        searching = false
    }
    fun pick(album: AlbumSummary?) = ui.write({ setPlaylistCover(playlistId, album) }) {
        ui.say(if (album != null) "Cover updated" else "Cover reset")
        onDone()
    }
    Column(modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 20.dp).padding(bottom = 12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text("Choose a cover", color = c.text, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
        if (coverAlbumId != null) SbSecondaryButton("Use the default", { pick(null) }, Modifier.testTag(PlaylistTags.CoverDefault))
        val own = coverCandidates(tracks)
        if (own.isNotEmpty()) {
            Text("From this playlist", color = c.text2, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            CoverGrid(own, coverAlbumId, ::pick)
        }
        Text("Search albums", color = c.text2, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
        SbTextField("Search albums", text, { text = it.take(200) }, Modifier.testTag(PlaylistTags.CoverSearch), placeholder = "Search albums")
        when {
            query.isNotEmpty() && results.isNotEmpty() -> CoverGrid(results, coverAlbumId, ::pick)
            query.isNotEmpty() && searching -> Text("Searching…", color = c.muted, fontSize = 13.sp)
            query.isNotEmpty() && failed -> Text("Couldn't search albums.", color = c.dangerText, fontSize = 13.sp)
            query.isNotEmpty() -> Text("No albums with a cover match.", color = c.muted, fontSize = 13.sp)
        }
    }
}

@Composable
private fun CoverGrid(albums: List<AlbumSummary>, current: String?, onPick: (AlbumSummary) -> Unit) {
    val c = SbTheme.colors
    LazyVerticalGrid(GridCells.Fixed(4), Modifier.heightIn(max = 280.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        items(albums, key = { it.id }) { a ->
            val on = a.id == current
            Box(
                Modifier
                    .clickable(role = Role.Button) { onPick(a) }
                    .then(if (on) Modifier.border(2.dp, c.accent, RoundedCornerShape(6.dp)) else Modifier)
                    .semantics { contentDescription = a.title }
                    .testTag(PlaylistTags.cover(a.id)),
            ) { SbCover(CoverRef(a.id, a.coverHash), a.title, CoverSize.Thumb, Modifier.fillMaxWidth()) }
        }
    }
}
