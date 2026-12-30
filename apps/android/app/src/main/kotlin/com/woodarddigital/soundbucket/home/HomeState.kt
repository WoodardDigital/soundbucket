package com.woodarddigital.soundbucket.home

import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.model.HomeCard
import com.woodarddigital.soundbucket.core.model.HomeKinds
import com.woodarddigital.soundbucket.core.model.HomeView

/** The chips above the Home rows. [wire] is what `preferences.homeFilter` stores. */
enum class HomeFilter(val wire: String, val label: String) {
    ALL("all", "All"),
    BOOKS("books", "Books"),
    MUSIC("music", "Music"),
    PODCASTS("podcasts", "Podcasts"),
    ;

    companion object {
        fun fromWire(value: String?): HomeFilter = entries.firstOrNull { it.wire == value } ?: ALL
    }
}

/** Which chips the account can use: a chip is offered when the matching kind of library is available. */
fun offeredFilters(me: MeSnapshot): List<HomeFilter> = buildList {
    add(HomeFilter.ALL)
    if (me.bookLibraries.isNotEmpty()) add(HomeFilter.BOOKS)
    if (me.musicLibraries.isNotEmpty()) add(HomeFilter.MUSIC)
    if (me.podcastsAvailable) add(HomeFilter.PODCASTS)
}

/** Chips are only worth showing when there is more than books (the web hides them for a books-only account). */
fun showsFilterChips(me: MeSnapshot): Boolean =
    me.loaded && (me.musicLibraries.isNotEmpty() || me.podcastsAvailable)

/** The chip to start on: the account's default when it is offered, else All. A [chosen] chip wins while it is offered. */
fun resolveFilter(me: MeSnapshot, chosen: HomeFilter?): HomeFilter {
    val offered = offeredFilters(me)
    val wanted = chosen ?: HomeFilter.fromWire(me.preferences.homeFilter)
    return if (wanted in offered) wanted else HomeFilter.ALL
}

/** What the screen is showing, in the web's precedence order. */
/** [AllHidden]: the account has libraries but switched them all off (Account > Libraries shown). */
enum class HomePhase { Loading, NoLibraries, AllHidden, Error, Scanning, OfflineEmpty, Content }

/** One card of the "Continue listening" strip. A book opens its detail, an episode opens its podcast. */
data class ContinueCard(
    val key: String,
    val isEpisode: Boolean,
    /** The book id, or the podcast id for an episode. */
    val targetId: String,
    val coverId: String,
    val coverHash: String?,
    /** Typographic fallback text: the book title or the show name. */
    val coverTitle: String,
    val title: String,
    val subtitle: String,
    val percent: Int,
    /** A sermon card (`kind: "sermon"`): it plays like a book but opens Sermon detail, and shows the preacher. */
    val isSermon: Boolean = false,
)

/** The episode id of an episode card (its key is `episode:<id>`); null for a book. */
val ContinueCard.episodeId: String? get() = if (isEpisode) key.removePrefix("episode:") else null

data class EpisodeRowUi(
    val key: String,
    val podcastId: String,
    val title: String,
    val meta: String,
    val coverHash: String?,
    val showTitle: String,
)

data class RecentCard(
    val key: String,
    val isBook: Boolean,
    val id: String,
    val title: String,
    val subtitle: String,
    val coverHash: String?,
)

data class TileUi(
    val key: String,
    val kind: String,
    val id: String,
    val title: String,
    val coverHash: String?,
    /** A playlist's cover album; null for other kinds and for playlists without a visible cover. */
    val coverAlbumId: String? = null,
    /** Where a tap goes, for a tile of a customized row (the fixed tiles are routed by [kind]). */
    val target: HomeTarget? = null,
)

/** Where a tap on a card of a customized row goes. */
sealed interface HomeTarget {
    data class Book(val id: String) : HomeTarget
    data class Sermon(val id: String) : HomeTarget
    data class Podcast(val id: String) : HomeTarget
    data class Album(val id: String) : HomeTarget
    data class Artist(val id: String) : HomeTarget
    data class Playlist(val id: String) : HomeTarget
    data class Genre(val id: String) : HomeTarget
    data object Liked : HomeTarget

    /** A library card: [kind] is `book`, `music` or `podcast`. */
    data class Library(val kind: String?) : HomeTarget
    data class View(val view: HomeView) : HomeTarget
}

/** What a card opens; null for a card this app cannot open (a type from a newer server, a view it does not know). */
fun HomeCard.target(): HomeTarget? = when (type) {
    "book" -> id?.let { HomeTarget.Book(it) }
    "sermon" -> id?.let { HomeTarget.Sermon(it) }
    "podcast" -> id?.let { HomeTarget.Podcast(it) }
    "episode" -> (podcastId ?: id)?.let { HomeTarget.Podcast(it) }
    "album" -> id?.let { HomeTarget.Album(it) }
    "artist" -> id?.let { HomeTarget.Artist(it) }
    "playlist" -> id?.let { HomeTarget.Playlist(it) }
    "genre" -> id?.let { HomeTarget.Genre(it) }
    "liked" -> HomeTarget.Liked
    "library" -> HomeTarget.Library(kind)
    "view" -> HomeView.fromWire(view)?.let { HomeTarget.View(it) }
    else -> null
}

/** One card of a pinned row. */
data class PinCardUi(
    val key: String,
    val type: String,
    val title: String,
    val subtitle: String?,
    /** The id to ask `/api/items/<id>/cover` for. */
    val coverId: String,
    val coverHash: String?,
    val coverAlbumId: String?,
    val target: HomeTarget,
)

/** One row of Home in the member's layout, with the cards of its kind already shaped for the existing components. */
data class HomeRowUi(
    val id: String,
    val kind: String,
    val title: String,
    val tiles: List<TileUi> = emptyList(),
    val continueCards: List<ContinueCard> = emptyList(),
    val episodes: List<EpisodeRowUi> = emptyList(),
    val recent: List<RecentCard> = emptyList(),
    val pins: List<PinCardUi> = emptyList(),
) {
    val isEmpty: Boolean
        get() = tiles.isEmpty() && continueCards.isEmpty() && episodes.isEmpty() && recent.isEmpty() && pins.isEmpty()
}

/** Which chip a pinned card belongs to (the web's `cardDomain`). */
fun PinCardUi.homeFilter(): HomeFilter = when (val t = target) {
    is HomeTarget.Book, is HomeTarget.Sermon -> HomeFilter.BOOKS
    is HomeTarget.Podcast -> HomeFilter.PODCASTS
    is HomeTarget.Album, is HomeTarget.Artist, is HomeTarget.Playlist, is HomeTarget.Genre, HomeTarget.Liked -> HomeFilter.MUSIC
    is HomeTarget.Library -> when (t.kind) { "music" -> HomeFilter.MUSIC; "podcast" -> HomeFilter.PODCASTS; else -> HomeFilter.BOOKS }
    is HomeTarget.View -> when (t.view) {
        HomeView.BOOKS, HomeView.BOOKS_IN_PROGRESS, HomeView.BOOKS_FINISHED -> HomeFilter.BOOKS
        HomeView.PODCASTS, HomeView.PODCASTS_LATEST -> HomeFilter.PODCASTS
        else -> HomeFilter.MUSIC
    }
}

/** Everything the server sent, shaped for drawing, before the chip is applied. */
data class HomeFeed(
    val continueCards: List<ContinueCard> = emptyList(),
    val newEpisodes: List<EpisodeRowUi> = emptyList(),
    val recent: List<RecentCard> = emptyList(),
    val tiles: List<TileUi> = emptyList(),
    /** The member's rows in order; null from a server that sent none, and then the four fixed lists above are drawn. */
    val rows: List<HomeRowUi>? = null,
) {
    /** The web's "scanning" test: nothing at all to show. A layout with no visible rows is the member's choice, not a scan. */
    val isBare: Boolean
        get() = if (rows != null) rows.isNotEmpty() && rows.all { it.isEmpty }
        else continueCards.isEmpty() && recent.isEmpty() && newEpisodes.isEmpty()
}

data class HomeBanner(val text: String, val kind: SbBannerKind)

data class HomeUiState(
    val greeting: String = "",
    val initial: String = "?",
    val phase: HomePhase = HomePhase.Loading,
    val filter: HomeFilter = HomeFilter.ALL,
    val offered: List<HomeFilter> = listOf(HomeFilter.ALL),
    val showChips: Boolean = false,
    val feed: HomeFeed = HomeFeed(),
    val banner: HomeBanner? = null,
    val refreshing: Boolean = false,
) {
    /** "Continue listening" under the chip: Music hides it, Books keeps books, Podcasts keeps episodes. */
    val continueCards: List<ContinueCard>
        get() = when (filter) {
            HomeFilter.MUSIC -> emptyList()
            HomeFilter.ALL -> feed.continueCards
            HomeFilter.BOOKS -> feed.continueCards.filter { !it.isEpisode }
            HomeFilter.PODCASTS -> feed.continueCards.filter { it.isEpisode }
        }

    val newEpisodes: List<EpisodeRowUi>
        get() = if (filter == HomeFilter.ALL || filter == HomeFilter.PODCASTS) feed.newEpisodes else emptyList()

    /** Books and albums mixed; Podcasts has none, Books only books, Music only albums. */
    val recent: List<RecentCard>
        get() = when (filter) {
            HomeFilter.PODCASTS -> emptyList()
            HomeFilter.ALL -> feed.recent
            HomeFilter.BOOKS -> feed.recent.filter { it.isBook }
            HomeFilter.MUSIC -> feed.recent.filter { !it.isBook }
        }

    /** Shortcut tiles are a music-side row: All and Music show them (Music without book tiles). */
    val tiles: List<TileUi>
        get() = when (filter) {
            HomeFilter.BOOKS, HomeFilter.PODCASTS -> emptyList()
            HomeFilter.ALL -> feed.tiles
            HomeFilter.MUSIC -> feed.tiles.filter { it.kind != "book" && it.kind != "sermon" }
        }

    val showTiles: Boolean get() = tiles.isNotEmpty()

    /** The member's rows under the chip (empty rows left out); null when Home is drawn from the fixed lists. */
    val rows: List<HomeRowUi>?
        get() = feed.rows?.mapNotNull { row ->
            val shown = when (row.kind) {
                HomeKinds.SHORTCUTS -> row.copy(
                    tiles = when (filter) {
                        HomeFilter.BOOKS, HomeFilter.PODCASTS -> emptyList()
                        HomeFilter.ALL -> row.tiles
                        HomeFilter.MUSIC -> row.tiles.filter { it.kind != "book" && it.kind != "sermon" }
                    },
                )
                HomeKinds.CONTINUE, HomeKinds.CONTINUE_BOOKS, HomeKinds.CONTINUE_PODCASTS -> row.copy(
                    continueCards = when (filter) {
                        HomeFilter.MUSIC -> emptyList()
                        HomeFilter.ALL -> row.continueCards
                        HomeFilter.BOOKS -> row.continueCards.filter { !it.isEpisode }
                        HomeFilter.PODCASTS -> row.continueCards.filter { it.isEpisode }
                    },
                )
                HomeKinds.NEW_EPISODES ->
                    if (filter == HomeFilter.ALL || filter == HomeFilter.PODCASTS) row else row.copy(episodes = emptyList())
                HomeKinds.RECENTLY_ADDED -> row.copy(
                    recent = when (filter) {
                        HomeFilter.PODCASTS -> emptyList()
                        HomeFilter.ALL -> row.recent
                        HomeFilter.BOOKS -> row.recent.filter { it.isBook }
                        HomeFilter.MUSIC -> row.recent.filter { !it.isBook }
                    },
                )
                HomeKinds.PINNED -> row.copy(pins = if (filter == HomeFilter.ALL) row.pins else row.pins.filter { it.homeFilter() == filter })
                else -> row.copy(tiles = emptyList(), continueCards = emptyList(), episodes = emptyList(), recent = emptyList(), pins = emptyList())
            }
            shown.takeUnless { it.isEmpty }
        }

    /** Episode ids that can be picked for a bulk action: the ones on screen under the chip. */
    val selectableEpisodeIds: List<String>
        get() = rows?.flatMap { r -> r.continueCards.mapNotNull { it.episodeId } + r.episodes.map { it.key } }
            ?: (continueCards.mapNotNull { it.episodeId } + newEpisodes.map { it.key })
}

/** What an Undo on a Home snackbar puts back. */
sealed interface HomeUndo {
    /** Mark as played or unplayed: each episode's progress before. */
    data class Restore(val before: List<EpisodeBefore>) : HomeUndo

    /** Remove from Home and Clear: the episodes to bring back. */
    data class Unhide(val episodeIds: List<String>) : HomeUndo
}

/** An episode's progress before a Mark as played or unplayed, for Undo. */
data class EpisodeBefore(val episodeId: String, val positionMs: Long, val durationMs: Long, val finished: Boolean)

/** A snackbar on Home, with Undo when [undo] is set. */
data class HomeMessage(val text: String, val undo: HomeUndo? = null)

const val HOME_CLEARED = "New episodes cleared"
const val HOME_CLEAR = "Clear"

/** "Marked as played", or "Marked 3 as played" for a selection. */
fun homeMarkedText(count: Int, played: Boolean): String = com.woodarddigital.soundbucket.podcasts.markedText(count, played)

/** "Removed from Home", or "Removed 3 from Home" for a selection. */
fun homeRemovedText(count: Int): String = if (count == 1) "Removed from Home" else "Removed $count from Home"

const val HOME_ROWS_EMPTY = "Nothing to show yet. Use Customize to add rows to Home."
const val HOME_ERROR = "Couldn't load your library."
const val HOME_ALL_HIDDEN = "All your libraries are hidden. Turn some back on under Account, Libraries shown."
const val HOME_NO_LIBRARIES = "Ask an admin to share a library with you."
const val HOME_SCANNING = "Your library is being scanned."
const val HOME_OFFLINE_EMPTY = "You're offline and nothing is saved on this phone yet."
const val HOME_BANNER_OFFLINE = "Can't reach the server. Showing what's saved on this phone."
const val HOME_BANNER_ERROR = "Couldn't refresh. Showing what's saved on this phone."
