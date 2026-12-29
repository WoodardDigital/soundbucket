package com.woodarddigital.soundbucket.music

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.RadioSeed
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.downloads.LocalDownloadUi
import com.woodarddigital.soundbucket.player.LocalPlayerUi

/** The hint under "Start radio" while the phone has no network (the web's wording). */
const val RADIO_OFFLINE_HINT = "Radio needs a connection."

/** One entry of a menu sheet that can be disabled and say why. */
data class MenuEntry(
    val label: String,
    val icon: SbIcon? = null,
    val destructive: Boolean = false,
    val enabled: Boolean = true,
    val hint: String? = null,
    val tag: String? = null,
    /** False when the entry opens something else and the menu must stay composed for it. */
    val closes: Boolean = true,
    val onClick: () -> Unit,
)

/** The list inside a menu sheet, drawable without a window (screenshots). */
@Composable
fun MenuEntries(entries: List<MenuEntry>, modifier: Modifier = Modifier, title: String? = null) {
    val c = SbTheme.colors
    Column(modifier.fillMaxWidth().navigationBarsPadding().padding(bottom = 8.dp).verticalScroll(rememberScrollState())) {
        if (title != null) {
            Text(title, color = c.muted, fontSize = 13.sp, modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp))
        }
        entries.forEach { e ->
            val tint = if (e.destructive) c.danger else c.text
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 52.dp)
                    .alpha(if (e.enabled) 1f else 0.5f)
                    .clickable(enabled = e.enabled, role = Role.Button, onClick = e.onClick)
                    .padding(horizontal = 20.dp, vertical = 6.dp)
                    .then(if (e.tag != null) Modifier.testTag(e.tag) else Modifier),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                if (e.icon != null) SbIconView(e.icon, tint, size = 22.dp)
                Column {
                    Text(e.label, color = tint, fontSize = 16.sp)
                    if (e.hint != null) Text(e.hint, color = c.muted, fontSize = 12.sp)
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MenuSheet(entries: List<MenuEntry>, onDismiss: () -> Unit, title: String? = null) {
    val c = SbTheme.colors
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = androidx.compose.material3.rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = c.surface2,
        contentColor = c.text,
    ) {
        MenuEntries(entries.map { e -> e.copy(onClick = { e.onClick(); if (e.closes) onDismiss() }) }, title = title)
    }
}

/** What a playlist page adds to a song's menu: remove it, and move it (null at the ends of the list). */
class PlaylistRowActions(val onRemove: () -> Unit, val onMoveUp: (() -> Unit)?, val onMoveDown: (() -> Unit)?)

/**
 * The song menu, the same everywhere (web parity): play next, add to queue, add to playlist, like, start radio, go to album
 * and artist, and the album download where the account may. On a playlist page "Add to playlist" reads "Add to another
 * playlist" and Remove, Move up and Move down come first.
 */
@Composable
fun trackMenuEntries(
    track: TrackSummary,
    liked: Boolean,
    onAddToPlaylist: () -> Unit,
    playlist: PlaylistRowActions? = null,
): List<MenuEntry> {
    val ui = LocalLibraryUi.current
    val player = LocalPlayerUi.current
    val nav = LocalMusicNav.current
    val downloads = LocalDownloadUi.current
    val offline = ui.collectOffline()
    val shareUi = com.woodarddigital.soundbucket.shares.LocalShareUi.current
    val sharing = com.woodarddigital.soundbucket.shares.shareEnabled()
    val nfcEntries = com.woodarddigital.soundbucket.nfc.nfcTagEntries(com.woodarddigital.soundbucket.nfc.trackNfcTarget(track))
    return buildList {
        if (playlist != null) {
            add(MenuEntry("Remove from playlist", SbIcon.Trash, destructive = true, tag = "menu_remove", onClick = playlist.onRemove))
            add(MenuEntry("Move up", SbIcon.Up, enabled = playlist.onMoveUp != null, tag = "menu_up", onClick = { playlist.onMoveUp?.invoke() }))
            add(MenuEntry("Move down", SbIcon.Down, enabled = playlist.onMoveDown != null, tag = "menu_down", onClick = { playlist.onMoveDown?.invoke() }))
        }
        add(MenuEntry("Play next", SbIcon.SkipNext, tag = "menu_play_next") { player.client.playNext(listOf(track)); ui.say("Playing next") })
        add(MenuEntry("Add to queue", SbIcon.Chapters, tag = "menu_queue") { player.client.addToQueue(listOf(track)); ui.say("Added to queue") })
        add(MenuEntry(if (playlist != null) "Add to another playlist" else "Add to playlist", SbIcon.Playlist, tag = "menu_add", closes = false, onClick = onAddToPlaylist))
        add(
            MenuEntry(
                if (liked) "Remove from Liked Songs" else "Like",
                if (liked) SbIcon.HeartFilled else SbIcon.Heart,
                tag = "menu_like",
            ) { ui.write({ setLiked(listOf(track.id), !liked) }) },
        )
        add(
            MenuEntry(
                "Start radio", SbIcon.Radio, enabled = !offline, hint = if (offline) RADIO_OFFLINE_HINT else null, tag = "menu_radio",
            ) { player.startRadio(RadioSeed("track", track.id)) },
        )
        add(MenuEntry("Go to album", SbIcon.Album, tag = "menu_album") { nav.onAlbum(track.albumId) })
        add(MenuEntry("Go to artist", SbIcon.User, tag = "menu_artist") { nav.onArtist(track.albumArtist.id) })
        if (sharing) {
            com.woodarddigital.soundbucket.shares.trackShareTarget(track)?.let { target ->
                add(MenuEntry(com.woodarddigital.soundbucket.shares.ShareActionLabel, SbIcon.Share, tag = "menu_share") { shareUi.open(target) })
            }
        }
        addAll(nfcEntries)
        if (track.canDownload) {
            add(MenuEntry("Download album", SbIcon.Download, tag = "menu_download") { downloads.start(DownloadKind.ALBUM, track.albumId) })
        }
    }
}

/** The song menu as a sheet, with its own add-to-playlist sheet. */
@Composable
fun TrackMenuSheet(track: TrackSummary, onDismiss: () -> Unit, playlist: PlaylistRowActions? = null) {
    val ui = LocalLibraryUi.current
    val liked = ui.collectLiked()
    var adding by remember { mutableStateOf(false) }
    if (adding) {
        AddToPlaylistSheet(AddTarget.Track(track), onDismiss = onDismiss)
    } else {
        MenuSheet(trackMenuEntries(track, track.id in liked, onAddToPlaylist = { adding = true }, playlist = playlist), onDismiss)
    }
}
