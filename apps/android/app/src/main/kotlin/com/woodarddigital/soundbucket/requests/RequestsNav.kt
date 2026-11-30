package com.woodarddigital.soundbucket.requests

import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import com.woodarddigital.soundbucket.nav.Album
import com.woodarddigital.soundbucket.nav.MusicRequests
import com.woodarddigital.soundbucket.nav.NewMusicRequest

/** Album requests (Lidarr): My requests and the search-and-request screen. The approver queue lives under Admin. */
fun NavGraphBuilder.requestsDestination(nav: NavHostController) {
    composable<MusicRequests> {
        MyRequestsScreen(
            onBack = { nav.popBackStack() },
            onNew = { nav.navigate(NewMusicRequest()) },
            onOpenAlbum = { nav.navigate(Album(it)) },
        )
    }
    composable<NewMusicRequest> {
        NewRequestScreen(
            onBack = { nav.popBackStack() },
            onOpenAlbum = { nav.navigate(Album(it)) },
            onOpenRequests = { nav.navigate(MusicRequests) { launchSingleTop = true } },
        )
    }
}
