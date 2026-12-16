package com.woodarddigital.soundbucket.shell

import androidx.navigation.NavDestination
import androidx.navigation.NavDestination.Companion.hierarchy
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.navigation.NavHostController
import androidx.navigation.compose.currentBackStackEntryAsState
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.nav.Account
import com.woodarddigital.soundbucket.nav.Admin as AdminRoute
import com.woodarddigital.soundbucket.nav.Album
import com.woodarddigital.soundbucket.nav.Artist
import com.woodarddigital.soundbucket.nav.BookDetail
import com.woodarddigital.soundbucket.nav.AdminRequests
import com.woodarddigital.soundbucket.nav.Downloads
import com.woodarddigital.soundbucket.nav.Drive
import com.woodarddigital.soundbucket.nav.DriveConnect
import com.woodarddigital.soundbucket.nav.DriveLibrary
import com.woodarddigital.soundbucket.nav.MusicRequests
import com.woodarddigital.soundbucket.nav.NewMusicRequest
import com.woodarddigital.soundbucket.nav.Upload
import com.woodarddigital.soundbucket.nav.Books as BooksRoute
import com.woodarddigital.soundbucket.nav.Genre
import com.woodarddigital.soundbucket.nav.Home as HomeRoute
import com.woodarddigital.soundbucket.nav.HomeCustomize
import com.woodarddigital.soundbucket.nav.Library as LibraryRoute
import com.woodarddigital.soundbucket.nav.Liked
import com.woodarddigital.soundbucket.nav.Music as MusicRoute
import com.woodarddigital.soundbucket.nav.Playlist
import com.woodarddigital.soundbucket.nav.PodcastDetail
import com.woodarddigital.soundbucket.nav.Podcasts as PodcastsRoute
import com.woodarddigital.soundbucket.nav.SermonDetail
import com.woodarddigital.soundbucket.nav.Sermons as SermonsRoute
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.navigation.NavDestination.Companion.hasRoute
import kotlin.reflect.KClass

/** The main destinations, in bar order (`apps/web/src/lib/ui/nav.ts`). [root] is the tab's start route. */
enum class MainTab(val label: String, val icon: SbIcon, val root: Any, private val owns: List<KClass<*>>) {
    Home("Home", SbIcon.Home, HomeRoute, listOf(HomeRoute::class, HomeCustomize::class)),
    Books("Books", SbIcon.Books, BooksRoute(), listOf(BooksRoute::class, BookDetail::class)),
    Sermons("Sermons", SbIcon.Mic, SermonsRoute, listOf(SermonsRoute::class, SermonDetail::class)),
    Music(
        "Music", SbIcon.Music, MusicRoute(),
        listOf(MusicRoute::class, Album::class, Artist::class, Genre::class, Liked::class, Playlist::class),
    ),
    Podcasts("Podcasts", SbIcon.Mic, PodcastsRoute, listOf(PodcastsRoute::class, PodcastDetail::class)),
    Library(
        "Library", SbIcon.Library, LibraryRoute,
        listOf(
            LibraryRoute::class, Account::class, Downloads::class, Upload::class, Drive::class, DriveConnect::class,
            DriveLibrary::class, MusicRequests::class, NewMusicRequest::class,
        ),
    ),
    Admin("Admin", SbIcon.Admin, AdminRoute, listOf(AdminRoute::class, AdminRequests::class));

    /** Does [destination] (or a graph above it) belong to this tab? Search belongs to none. */
    fun owns(destination: NavDestination): Boolean = destination.hierarchy.any { d -> owns.any { d.hasRoute(it) } }

    companion object {
        fun forDestination(destination: NavDestination?): MainTab? =
            destination?.let { d -> entries.firstOrNull { it.owns(d) } }
    }
}

/** What a signed-in session decides about the chrome. Fed from `GET /api/me`. */
data class ShellState(
    /** False until the first `GET /api/me` finished, successfully or not. */
    val ready: Boolean = false,
    val isAdmin: Boolean = false,
    val libraries: List<MeLibrary> = emptyList(),
    /** The session is restricted: the host sends the user to two-factor enrolment. */
    val needsEnrolment: Boolean = false,
) {
    val tabs: List<MainTab> get() = NavDestinationsPolicy.tabs(isAdmin, libraries)
}

/**
 * Which tabs the bar shows. Home, Books, Music, Podcasts and Library always show, whatever libraries the account has
 * (the screens show empty states, as the web does); Admin follows Library for server admins only. Sermons follows Books
 * only when [libraries] (the account's accessible libraries from `GET /api/me`, granted ones included) has a sermons
 * library. A server that does not send `bookLayout` never has one.
 */
object NavDestinationsPolicy {
    fun tabs(isAdmin: Boolean, libraries: List<MeLibrary> = emptyList()): List<MainTab> {
        val hasSermons = libraries.any { it.isSermons }
        return MainTab.entries.filter { (it != MainTab.Admin || isAdmin) && (it != MainTab.Sermons || hasSermons) }
    }
}

/**
 * Switches tab with one back stack per tab: leaving a tab saves its stack, coming back restores it. Tapping the tab you
 * are already on pops it back to its root.
 */
fun NavHostController.switchTab(tab: MainTab) {
    val current = currentDestination
    if (current != null && tab.owns(current)) {
        popBackStack(tab.root::class, inclusive = false)
        return
    }
    navigate(tab.root) {
        popUpTo(graph.findStartDestination().id) { saveState = true }
        launchSingleTop = true
        restoreState = true
    }
}

/** The tab the current back stack entry belongs to, or null (Search, or nothing yet). */
@Composable
fun NavHostController.currentTab(): MainTab? {
    val entry by currentBackStackEntryAsState()
    return MainTab.forDestination(entry?.destination)
}
