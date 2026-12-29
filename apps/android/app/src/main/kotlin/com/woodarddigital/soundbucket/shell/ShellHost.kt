package com.woodarddigital.soundbucket.shell

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.navigation.compose.rememberNavController
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.SbWidthClass
import com.woodarddigital.soundbucket.nav.Album
import com.woodarddigital.soundbucket.nav.Artist
import com.woodarddigital.soundbucket.nav.Playlist
import com.woodarddigital.soundbucket.player.LocalPlayerUi
import com.woodarddigital.soundbucket.player.NotificationPermissionEffect
import com.woodarddigital.soundbucket.player.PlayerDock
import com.woodarddigital.soundbucket.player.PlayerOverlay
import com.woodarddigital.soundbucket.player.PlayerUi
import com.woodarddigital.soundbucket.player.PlayerViewModel
import com.woodarddigital.soundbucket.downloads.DownloadUiViewModel
import com.woodarddigital.soundbucket.downloads.LocalDownloadUi
import com.woodarddigital.soundbucket.music.LibraryMessages
import com.woodarddigital.soundbucket.music.LibraryUiViewModel
import com.woodarddigital.soundbucket.music.LocalLibraryUi
import com.woodarddigital.soundbucket.music.LocalMusicNav
import com.woodarddigital.soundbucket.music.MusicNav

/** Hilt side of the shell: the destination the app root shows after sign-in. [MainShell] itself needs no Hilt. */
@Composable
fun ShellHost(onEnrol: () -> Unit, onSignedOut: () -> Unit, vm: ShellViewModel = hiltViewModel()) {
    val state by vm.state.collectAsState()
    val offline by vm.offline.collectAsState()
    LaunchedEffect(state.needsEnrolment) { if (state.needsEnrolment) onEnrol() }

    if (!state.ready) {
        // A blank frame in the theme colour while the account is read; the shell opens even if that fails.
        Box(Modifier.fillMaxSize().background(SbTheme.colors.bg), contentAlignment = Alignment.Center) { SbLoading() }
        return
    }
    val nav = rememberNavController()
    val widthClass = SbWidthClass.of(LocalConfiguration.current.screenWidthDp)
    val player: PlayerViewModel = hiltViewModel()
    val downloads: DownloadUiViewModel = hiltViewModel()
    val library: LibraryUiViewModel = hiltViewModel()
    val homePins: com.woodarddigital.soundbucket.home.HomePinsViewModel = hiltViewModel()
    val share: com.woodarddigital.soundbucket.shares.ShareViewModel = hiltViewModel()
    val nfc: com.woodarddigital.soundbucket.nfc.NfcWriteViewModel = hiltViewModel()
    var expanded by rememberSaveable { mutableStateOf(false) }
    val ui = remember(player) { PlayerUi(player.client) { expanded = true } }
    // Start the player service connection once signed in; it restores the last item paused.
    LaunchedEffect(player) { player.client.connect() }
    val skip by player.skip.collectAsState()
    val playing by player.client.state.collectAsState()
    NotificationPermissionEffect(playing.isPlaying)
    val musicNav = remember(nav) { MusicNav(onAlbum = { nav.navigate(Album(it)) }, onArtist = { nav.navigate(Artist(it)) }, onPlaylist = { nav.navigate(Playlist(it)) }) }
    CompositionLocalProvider(
        LocalPlayerUi provides ui, LocalDownloadUi provides downloads.ui,
        LocalLibraryUi provides library.ui, LocalMusicNav provides musicNav,
        com.woodarddigital.soundbucket.shares.LocalShareUi provides share,
        com.woodarddigital.soundbucket.nfc.LocalNfcUi provides nfc,
        com.woodarddigital.soundbucket.home.LocalHomePins provides homePins.pins,
    ) {
        MainShell(
            state.tabs, widthClass, offline, nav,
            dock = { PlayerDock(player.client, expanded, onOpen = { expanded = true }, skip = skip) },
            player = {
                PlayerOverlay(
                    player, expanded, onCollapse = { expanded = false },
                    onAlbum = { nav.navigate(Album(it)) },
                    onArtist = { nav.navigate(Artist(it)) },
                )
            },
            overlay = { LibraryMessages(library.ui); com.woodarddigital.soundbucket.shares.ShareSheetHost(share); com.woodarddigital.soundbucket.nfc.NfcSheetHost(nfc) },
            // Any tab closes the full player and goes to that tab.
            onTabTap = { expanded = false },
        ) {
            mainGraph(nav, onSignOut = { player.client.unload(); vm.signOut(onSignedOut) })
        }
    }
}
