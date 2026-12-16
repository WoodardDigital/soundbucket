package com.woodarddigital.soundbucket.home

import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import com.woodarddigital.soundbucket.core.model.HomeView
import com.woodarddigital.soundbucket.nav.Album
import com.woodarddigital.soundbucket.nav.BookDetail
import com.woodarddigital.soundbucket.nav.Books
import com.woodarddigital.soundbucket.nav.Home
import com.woodarddigital.soundbucket.nav.HomeCustomize
import com.woodarddigital.soundbucket.nav.Account
import com.woodarddigital.soundbucket.nav.Artist
import com.woodarddigital.soundbucket.nav.Genre
import com.woodarddigital.soundbucket.nav.Liked
import com.woodarddigital.soundbucket.nav.Music
import com.woodarddigital.soundbucket.nav.MusicRequests
import com.woodarddigital.soundbucket.nav.PodcastDetail
import com.woodarddigital.soundbucket.nav.Podcasts
import com.woodarddigital.soundbucket.nav.Playlist
import com.woodarddigital.soundbucket.nav.Search
import com.woodarddigital.soundbucket.nav.SermonDetail
import com.woodarddigital.soundbucket.nav.Sermons

/**
 * The route a pinned view opens. Books in progress and Finished books open the Books list on that filter; Latest
 * episodes has no screen of its own here, so it opens Podcasts. The Music views open the matching Music tab.
 */
fun HomeView.route(): Any = when (this) {
    HomeView.BOOKS -> Books()
    HomeView.BOOKS_IN_PROGRESS -> Books(status = "inprogress")
    HomeView.BOOKS_FINISHED -> Books(status = "finished")
    HomeView.PODCASTS, HomeView.PODCASTS_LATEST -> Podcasts
    HomeView.MUSIC_ALBUMS -> Music(tab = "albums")
    HomeView.MUSIC_ARTISTS -> Music(tab = "artists")
    HomeView.MUSIC_PLAYLISTS -> Music(tab = "playlists")
    HomeView.REQUESTS -> MusicRequests
}

/** The route a tap on a card of a customized row opens. A library card opens its kind's tab. */
fun HomeTarget.route(): Any = when (this) {
    is HomeTarget.Book -> BookDetail(id)
    is HomeTarget.Sermon -> SermonDetail(id)
    is HomeTarget.Podcast -> PodcastDetail(id)
    is HomeTarget.Album -> Album(id)
    is HomeTarget.Artist -> Artist(id)
    is HomeTarget.Playlist -> Playlist(id)
    is HomeTarget.Genre -> Genre(id)
    HomeTarget.Liked -> Liked
    is HomeTarget.Library -> when (kind) {
        "music" -> Music()
        "podcast" -> Podcasts
        "sermon" -> Sermons
        else -> Books()
    }
    is HomeTarget.View -> view.route()
}

/** The Home tab and its Customize editor. */
fun NavGraphBuilder.homeDestination(nav: NavHostController) {
    composable<Home> {
        HomeScreen(
            onSearch = { nav.navigate(Search()) },
            onAccount = { nav.navigate(Account) },
            onBook = { nav.navigate(BookDetail(it)) },
            onSermon = { nav.navigate(SermonDetail(it)) },
            onPodcast = { nav.navigate(PodcastDetail(it)) },
            onAlbum = { nav.navigate(Album(it)) },
            onPlaylist = { nav.navigate(Playlist(it)) },
            onLiked = { nav.navigate(Liked) },
            onMusic = { nav.navigate(Music(tab = "albums")) },
            onTarget = { nav.navigate(it.route()) },
            onCustomize = { nav.navigate(HomeCustomize) },
        )
    }
    composable<HomeCustomize> {
        CustomizeScreen(onBack = { nav.popBackStack() })
    }
}
