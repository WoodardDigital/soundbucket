package com.woodarddigital.soundbucket.music

import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import androidx.navigation.toRoute
import com.woodarddigital.soundbucket.nav.MusicRequests
import com.woodarddigital.soundbucket.nav.Album
import com.woodarddigital.soundbucket.nav.Artist
import com.woodarddigital.soundbucket.nav.Genre
import com.woodarddigital.soundbucket.nav.Liked
import com.woodarddigital.soundbucket.nav.Music
import com.woodarddigital.soundbucket.nav.Playlist
import com.woodarddigital.soundbucket.nav.Search

/** The Music tab and its detail screens (album, artist, genre, liked songs, playlist). Read-only in A1. */
fun NavGraphBuilder.musicDestination(nav: NavHostController) {
    composable<Music> {
        MusicRootScreen(
            onAlbum = { nav.navigate(Album(it)) },
            onArtist = { nav.navigate(Artist(it)) },
            onGenre = { nav.navigate(Genre(it)) },
            onPlaylist = { nav.navigate(Playlist(it)) },
            onLiked = { nav.navigate(Liked) },
            onSearch = { nav.navigate(Search()) },
            onRequests = { nav.navigate(MusicRequests) },
        )
    }
    composable<Album> {
        AlbumScreen(
            onBack = { nav.popBackStack() },
            onArtist = { nav.navigate(Artist(it)) },
            onGenre = { nav.navigate(Genre(it)) },
        )
    }
    composable<Artist> {
        ArtistScreen(onBack = { nav.popBackStack() }, onAlbum = { nav.navigate(Album(it)) })
    }
    composable<Genre> {
        GenreScreen(onBack = { nav.popBackStack() }, onAlbum = { nav.navigate(Album(it)) })
    }
    composable<Liked> { LikedScreen(onBack = { nav.popBackStack() }) }
    composable<Playlist> { entry ->
        // The Liked Songs card of an older link may arrive as playlist "liked".
        if (entry.toRoute<Playlist>().id == "liked") {
            LikedScreen(onBack = { nav.popBackStack() })
        } else {
            PlaylistScreen(onBack = { nav.popBackStack() })
        }
    }
}
