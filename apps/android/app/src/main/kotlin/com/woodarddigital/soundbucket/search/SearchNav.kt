package com.woodarddigital.soundbucket.search

import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import com.woodarddigital.soundbucket.nav.Album
import com.woodarddigital.soundbucket.nav.Artist
import com.woodarddigital.soundbucket.nav.BookDetail
import com.woodarddigital.soundbucket.nav.NewMusicRequest
import com.woodarddigital.soundbucket.nav.PodcastDetail
import com.woodarddigital.soundbucket.nav.Playlist
import com.woodarddigital.soundbucket.nav.Search
import com.woodarddigital.soundbucket.nav.SermonDetail

/** Search is not a tab: Home and the Classic top bar open it (with `q` pre-filled). */
fun NavGraphBuilder.searchDestination(nav: NavHostController) {
    composable<Search> {
        SearchScreen(
            onBack = { nav.popBackStack() },
            onBook = { nav.navigate(BookDetail(it)) },
            onSermon = { nav.navigate(SermonDetail(it)) },
            onShow = { nav.navigate(PodcastDetail(it)) },
            onAlbum = { nav.navigate(Album(it)) },
            onArtist = { nav.navigate(Artist(it)) },
            onPlaylist = { nav.navigate(Playlist(it)) },
            // The web's /music/requests/new?q=: the request search opens with what was typed.
            onRequestAlbum = { nav.navigate(NewMusicRequest(it)) },
        )
    }
}
