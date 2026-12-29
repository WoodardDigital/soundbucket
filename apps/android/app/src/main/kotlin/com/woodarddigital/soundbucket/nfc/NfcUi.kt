package com.woodarddigital.soundbucket.nfc

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.AlbumDetail
import com.woodarddigital.soundbucket.core.model.ItemDetail
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.player.PlayerState
import com.woodarddigital.soundbucket.core.player.trackArtists
import com.woodarddigital.soundbucket.music.MenuEntry

/** What the write sheet needs to know about the thing a tag will play. [coverId] and [coverHash] draw the cover. */
data class NfcTarget(
    val kind: TagKind,
    val id: String,
    val title: String,
    val subtitle: String = "",
    val coverId: String? = null,
    val coverHash: String? = null,
)

/**
 * What a screen needs to offer "Write to NFC tag": whether the phone has NFC at all, and "open the sheet for this".
 * Screens read it from [LocalNfcUi] (as they read sharing from `LocalShareUi`), so no screen constructor changes and
 * screenshot tests get one that shows nothing.
 */
interface NfcUi {
    /** False on a phone without NFC hardware: every NFC action is hidden. */
    val available: Boolean

    fun open(target: NfcTarget)

    /** Writes a tag for what the player has loaded (the player screen's menu). Does nothing when nothing is loaded. */
    fun openLoaded(state: PlayerState)
}

object NoNfcUi : NfcUi {
    override val available: Boolean = false
    override fun open(target: NfcTarget) = Unit
    override fun openLoaded(state: PlayerState) = Unit
}

val LocalNfcUi = staticCompositionLocalOf<NfcUi> { NoNfcUi }

object NfcTags {
    const val Open = "nfc_open"
    const val Sheet = "nfc_sheet"
    const val Waiting = "nfc_waiting"
    const val Written = "nfc_written"
    const val Failed = "nfc_failed"
    const val Off = "nfc_off"
    const val Settings = "nfc_settings"
    const val Done = "nfc_done"
    const val Close = "nfc_close"
    const val TryAgain = "nfc_try_again"
    const val TrackRepeat = "nfc_track_repeat"
    const val Repeat = "nfc_repeat"
    const val Shuffle = "nfc_shuffle"
    const val Others = "nfc_others"
    const val OthersNote = "nfc_others_note"
}

/** The id the server uses for Liked Songs. */
const val LikedTagId = "liked"

fun trackNfcTarget(t: TrackSummary) = NfcTarget(TagKind.Track, t.id, t.title, trackArtists(t), t.albumId, t.coverHash)

fun albumNfcTarget(a: AlbumDetail) = NfcTarget(TagKind.Album, a.id, a.title, a.albumArtist.name, a.id, a.coverHash)

/** Null when [id] is not one a tag can hold, or is a local id that has not reached the server. */
fun playlistNfcTarget(id: String, name: String, coverAlbumId: String? = null, coverHash: String? = null): NfcTarget? =
    // A playlist made on this phone and not yet on the server has a local id that no other phone can find.
    if (PlayLink.validId(id) && !id.startsWith("local-")) NfcTarget(TagKind.Playlist, id, name, "", coverAlbumId, coverHash) else null

fun bookNfcTarget(d: ItemDetail): NfcTarget {
    val kind = if (d.kind == "sermon") TagKind.Sermon else TagKind.Book
    return NfcTarget(kind, d.id, d.title, d.authors.joinToString(", ") { it.name }, d.id, d.coverHash)
}

/** The menu rows for a target: one "Write to NFC tag", or none when the phone has no NFC or the target is null. */
@Composable
fun nfcTagEntries(target: NfcTarget?): List<MenuEntry> {
    val ui = LocalNfcUi.current
    if (target == null || !ui.available) return emptyList()
    return listOf(MenuEntry(NfcText.ActionLabel, SbIcon.Radio, tag = "menu_nfc") { ui.open(target) })
}

/** A "Write to NFC tag" row for a detail screen; draws nothing without NFC. */
@Composable
fun NfcTagAction(target: NfcTarget?, modifier: Modifier = Modifier) {
    val ui = LocalNfcUi.current
    if (target == null || !ui.available) return
    val c = SbTheme.colors
    Row(
        modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Button) { ui.open(target) }.testTag(NfcTags.Open),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        SbIconView(SbIcon.Radio, c.accentText, size = 20.dp)
        Text(NfcText.ActionLabel, color = c.accentText, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
    }
}
