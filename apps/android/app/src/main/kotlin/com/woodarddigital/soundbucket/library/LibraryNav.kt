package com.woodarddigital.soundbucket.library

import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.downloads.DownloadsScreen
import com.woodarddigital.soundbucket.account.AccountScreen
import com.woodarddigital.soundbucket.drive.driveDestination
import com.woodarddigital.soundbucket.nav.Account
import com.woodarddigital.soundbucket.nav.AdminRequests
import com.woodarddigital.soundbucket.nav.Drive
import com.woodarddigital.soundbucket.nav.Music
import com.woodarddigital.soundbucket.nav.MyShares
import com.woodarddigital.soundbucket.nav.MusicRequests
import com.woodarddigital.soundbucket.nav.Upload
import com.woodarddigital.soundbucket.requests.requestsDestination
import com.woodarddigital.soundbucket.upload.uploadDestination
import com.woodarddigital.soundbucket.nav.Album
import com.woodarddigital.soundbucket.nav.BookDetail
import com.woodarddigital.soundbucket.nav.Downloads
import com.woodarddigital.soundbucket.nav.Library
import com.woodarddigital.soundbucket.nav.Liked
import com.woodarddigital.soundbucket.nav.Playlist
import com.woodarddigital.soundbucket.nav.PodcastDetail

/** Library (the real screen), Account, Downloads, and the screens it opens: Upload, Google Drive and album requests. */
fun NavGraphBuilder.libraryDestination(nav: NavHostController, onSignOut: () -> Unit) {
    composable<Library> {
        LibraryScreen(
            LibraryActions(
                onDownloads = { nav.navigate(Downloads) },
                onPlaylists = { nav.navigate(Music("playlists")) },
                onMyRequests = { nav.navigate(MusicRequests) },
                onApproverRequests = { nav.navigate(AdminRequests) },
                onDrive = { nav.navigate(Drive) { launchSingleTop = true } },
                onUpload = { nav.navigate(Upload) },
                onAccount = { nav.navigate(Account) },
                onSignOut = onSignOut,
            ),
        )
    }
    composable<Downloads> {
        DownloadsScreen(
            onBack = { nav.popBackStack() },
            onOpen = { row ->
                when (row.kind) {
                    DownloadKind.BOOK -> nav.navigate(BookDetail(row.targetId))
                    DownloadKind.ALBUM -> nav.navigate(Album(row.targetId))
                    DownloadKind.PLAYLIST -> nav.navigate(Playlist(row.targetId))
                    DownloadKind.LIKED -> nav.navigate(Liked)
                    DownloadKind.EPISODE -> row.podcastId?.let { nav.navigate(PodcastDetail(it)) }
                }
            },
        )
    }
    composable<Account> { AccountScreen(onBack = { nav.popBackStack() }, onSignOut = onSignOut, onMyShares = { nav.navigate(MyShares) }) }
    composable<MyShares> { com.woodarddigital.soundbucket.shares.MySharesScreen(onBack = { nav.popBackStack() }) }
    uploadDestination(nav)
    driveDestination(nav)
    requestsDestination(nav)
}
