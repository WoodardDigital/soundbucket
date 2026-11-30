package com.woodarddigital.soundbucket.home

import com.woodarddigital.soundbucket.books.FakeBooksRepository
import com.woodarddigital.soundbucket.books.FakeMe
import com.woodarddigital.soundbucket.books.FakeNetwork
import com.woodarddigital.soundbucket.books.FakeOutbox
import com.woodarddigital.soundbucket.books.library
import com.woodarddigital.soundbucket.books.snapshot
import com.woodarddigital.soundbucket.core.data.HomeData
import com.woodarddigital.soundbucket.core.model.HomeCard
import com.woodarddigital.soundbucket.core.model.HomeKinds
import com.woodarddigital.soundbucket.core.model.HomeView
import com.woodarddigital.soundbucket.nav.Album
import com.woodarddigital.soundbucket.nav.Artist
import com.woodarddigital.soundbucket.nav.BookDetail
import com.woodarddigital.soundbucket.nav.Books
import com.woodarddigital.soundbucket.nav.Genre
import com.woodarddigital.soundbucket.nav.Liked
import com.woodarddigital.soundbucket.nav.Music
import com.woodarddigital.soundbucket.nav.MusicRequests
import com.woodarddigital.soundbucket.nav.Playlist
import com.woodarddigital.soundbucket.nav.PodcastDetail
import com.woodarddigital.soundbucket.nav.Podcasts
import com.woodarddigital.soundbucket.music.RecordingWriter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** Home drawing the member's rows (and falling back to today's Home when the server sent none). */
@OptIn(ExperimentalCoroutinesApi::class)
class HomeRowsTest {
    private val me = FakeMe(snapshot(libraries = listOf(library("lb", "book"), library("lm", "music"), library("lp", "podcast"))))
    private val books = FakeBooksRepository()
    private val network = FakeNetwork()
    private val writer = RecordingWriter()
    private val outbox = FakeOutbox()

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After fun tearDown() = Dispatchers.resetMain()

    private fun vm() = HomeViewModel(me, books, network, writer, outbox) { NOW }

    private fun TestScope.watch(vm: HomeViewModel) {
        vm.state.let { s -> backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { s.collect { } } }
    }

    // --- rows versus the legacy fallback ---------------------------------------------------------------------------

    @Test fun withoutRowsHomeIsExactlyTheFixedFourSections() = runTest {
        books.home.value = richHome()
        val vm = vm().also { watch(it) }
        val s = vm.state.value
        assertNull(s.feed.rows)
        assertNull(s.rows)
        assertEquals(3, s.continueCards.size)
        assertEquals(2, s.newEpisodes.size)
        assertEquals(4, s.recent.size)
        assertEquals(4, s.tiles.size)
        assertEquals(HomePhase.Content, s.phase)
    }

    @Test fun withRowsHomeDrawsThemInTheOrderTheServerSent() = runTest {
        books.home.value = richHomeWithRows()
        val vm = vm().also { watch(it) }
        val rows = vm.state.value.rows!!
        assertEquals(listOf("shortcuts", "pinned1", "continue_books", "new_episodes", "recent"), rows.map { it.id })
        assertEquals("Favorites", rows[1].title)
        assertEquals(listOf("shortcuts", "pinned", "continue_books", "new_episodes", "recently_added"), rows.map { it.kind })
    }

    @Test fun rowsComeFromTheRowsNotTheLegacyLists() = runTest {
        // The legacy lists hold three continue cards; the row holds one.
        books.home.value = richHomeWithRows()
        val vm = vm().also { watch(it) }
        val row = vm.state.value.rows!!.single { it.kind == HomeKinds.CONTINUE_BOOKS }
        assertEquals(1, row.continueCards.size)
        assertEquals(3, vm.state.value.feed.continueCards.size)
    }

    @Test fun anEmptyLayoutIsContentNotAScan() = runTest {
        books.home.value = HomeData(rows = emptyList())
        me.flow.value = snapshot(libraries = listOf(library("lb", "book")))
        val vm = vm().also { watch(it) }
        assertEquals(HomePhase.Content, vm.state.value.phase)
        assertEquals(emptyList<HomeRowUi>(), vm.state.value.rows)
    }

    @Test fun defaultRowsWithNothingInThemAreStillTheScanningMessage() = runTest {
        books.home.value = HomeData(rows = listOf(resolved("shortcuts", "shortcuts"), resolved("continue", "continue")))
        me.flow.value = snapshot(libraries = listOf(library("lb", "book")))
        val vm = vm().also { watch(it) }
        assertEquals(HomePhase.Scanning, vm.state.value.phase)
    }

    @Test fun offlineKeepsTheCachedRowsAndTheBanner() = runTest {
        books.home.value = richHomeWithRows()
        books.homeResult = com.woodarddigital.soundbucket.core.data.RefreshResult.Offline
        val vm = vm().also { watch(it) }
        assertEquals(HomePhase.Content, vm.state.value.phase)
        assertEquals(5, vm.state.value.rows!!.size)
        assertNotNull(vm.state.value.banner)
    }

    // --- what each row of a kind holds -----------------------------------------------------------------------------

    @Test fun shortcutTilesCarryWhereTheyGo() = runTest {
        books.home.value = richHomeWithRows()
        val vm = vm().also { watch(it) }
        val tiles = vm.state.value.rows!![0].tiles
        assertEquals(listOf("playlist", "album", "liked", "book"), tiles.map { it.kind })
        assertEquals(
            listOf(HomeTarget.Playlist("pl1"), HomeTarget.Album("a2"), HomeTarget.Liked, HomeTarget.Book("b5")),
            tiles.map { it.target },
        )
    }

    @Test fun continueCardsAndNewEpisodesReadLikeTheFixedOnes() = runTest {
        books.home.value = richHomeWithRows()
        books.chapterByBook["b1"] = 12
        val vm = vm().also { watch(it) }
        val rows = vm.state.value.rows!!
        val book = rows.single { it.kind == HomeKinds.CONTINUE_BOOKS }.continueCards.single()
        assertEquals("book:b1", book.key)
        assertEquals(62, book.percent)
        assertTrue(book.subtitle.startsWith("Chapter 12 · "))
        val episodes = rows.single { it.kind == HomeKinds.NEW_EPISODES }.episodes
        assertEquals(listOf("e2", "e3"), episodes.map { it.key })
        assertEquals("Field Notes · Today · 46 min", episodes[0].meta)
        assertEquals("pod-field-notes", episodes[0].podcastId)
        val recent = rows.single { it.kind == HomeKinds.RECENTLY_ADDED }.recent
        assertEquals(listOf("Audiobook · Bram Stoker", "Album · Glenn Gould"), recent.map { it.subtitle })
        assertEquals(listOf(true, false), recent.map { it.isBook })
    }

    @Test fun anEpisodeInAContinueRowOpensItsPodcastAndPlaysAsAnEpisode() = runTest {
        books.home.value = richHomeWithRows(
            listOf(
                resolved(
                    "c", HomeKinds.CONTINUE,
                    card("episode", "e9", "Night trains", podcastId = "pod-1", podcastTitle = "Field Notes", durationMs = 2_760_000,
                        progress = com.woodarddigital.soundbucket.core.model.HomeCardProgress(1_100_000, 2_760_000)),
                ),
            ),
        )
        val vm = vm().also { watch(it) }
        val c = vm.state.value.rows!!.single().continueCards.single()
        assertEquals("episode:e9", c.key)
        assertEquals("pod-1", c.targetId)
        assertEquals("e9", c.episodeId)
        assertEquals(40, c.percent)
        assertEquals("Field Notes · 28 min left", c.subtitle)
    }

    @Test fun aPinnedRowHoldsOneCardPerPinWithItsTarget() = runTest {
        books.home.value = richHomeWithRows()
        val vm = vm().also { watch(it) }
        val pins = vm.state.value.rows!![1].pins
        assertEquals(8, pins.size)
        assertEquals("The Odyssey", pins[0].title)
        assertEquals("Homer", pins[0].subtitle)
        assertEquals("h3", pins[0].coverHash)
        assertEquals("b3", pins[0].coverId)
    }

    @Test fun aCardThisAppCannotOpenIsLeftOut() = runTest {
        books.home.value = richHomeWithRows(
            listOf(
                resolved(
                    "p", HomeKinds.PINNED,
                    card("mystery", "z", "From a newer server"), card("view", null, "Old view", view = "teleport"), card("book", "b", "Real"),
                ),
            ),
        )
        val vm = vm().also { watch(it) }
        assertEquals(listOf("Real"), vm.state.value.rows!!.single().pins.map { it.title })
    }

    // --- the chips -------------------------------------------------------------------------------------------------

    @Test fun theChipsFilterRowsAsTheWebDoes() = runTest {
        books.home.value = richHomeWithRows()
        val vm = vm().also { watch(it) }
        vm.selectFilter(HomeFilter.BOOKS)
        var rows = vm.state.value.rows!!
        assertEquals(listOf("pinned1", "continue_books", "recent"), rows.map { it.id })
        assertEquals(listOf("The Odyssey", "Books in progress"), rows[0].pins.map { it.title })
        assertEquals(listOf("b4"), rows[2].recent.map { it.id })

        vm.selectFilter(HomeFilter.MUSIC)
        rows = vm.state.value.rows!!
        assertEquals(listOf("shortcuts", "pinned1", "recent"), rows.map { it.id })
        assertEquals(listOf("playlist", "album", "liked"), rows[0].tiles.map { it.kind })

        vm.selectFilter(HomeFilter.PODCASTS)
        rows = vm.state.value.rows!!
        assertEquals(listOf("pinned1", "new_episodes"), rows.map { it.id })
        assertEquals(listOf("Field Notes"), rows[0].pins.map { it.title })
    }

    // --- taps ------------------------------------------------------------------------------------------------------

    private fun target(card: HomeCard) = card.target()

    @Test fun aCardsTypeDecidesWhereATapGoes() {
        assertEquals(HomeTarget.Book("b"), target(card("book", "b", "t")))
        assertEquals(HomeTarget.Podcast("p"), target(card("podcast", "p", "t")))
        assertEquals(HomeTarget.Podcast("show"), target(card("episode", "e", "t", podcastId = "show")))
        assertEquals(HomeTarget.Album("a"), target(card("album", "a", "t")))
        assertEquals(HomeTarget.Artist("r"), target(card("artist", "r", "t")))
        assertEquals(HomeTarget.Playlist("l"), target(card("playlist", "l", "t")))
        assertEquals(HomeTarget.Genre("g"), target(card("genre", "g", "t")))
        assertEquals(HomeTarget.Liked, target(card("liked", null, "t")))
        assertEquals(HomeTarget.Library("music"), target(card("library", "l", "t", kind = "music")))
        assertEquals(HomeTarget.View(HomeView.REQUESTS), target(card("view", null, "t", view = "requests")))
        assertNull(target(card("book", null, "t")))
        assertNull(target(card("whatever", "x", "t")))
    }

    @Test fun everyCardTypeOpensTheMatchingScreen() {
        assertEquals(BookDetail("b"), HomeTarget.Book("b").route())
        assertEquals(PodcastDetail("p"), HomeTarget.Podcast("p").route())
        assertEquals(Album("a"), HomeTarget.Album("a").route())
        assertEquals(Artist("r"), HomeTarget.Artist("r").route())
        assertEquals(Playlist("l"), HomeTarget.Playlist("l").route())
        assertEquals(Genre("g"), HomeTarget.Genre("g").route())
        assertEquals(Liked, HomeTarget.Liked.route())
        assertEquals(Music(), HomeTarget.Library("music").route())
        assertEquals(Podcasts, HomeTarget.Library("podcast").route())
        assertEquals(Books(), HomeTarget.Library("book").route())
        assertEquals(Books(), HomeTarget.Library(null).route())
    }

    @Test fun everyViewOpensItsScreen() {
        assertEquals(Books(), HomeView.BOOKS.route())
        assertEquals(Books(status = "inprogress"), HomeView.BOOKS_IN_PROGRESS.route())
        assertEquals(Books(status = "finished"), HomeView.BOOKS_FINISHED.route())
        assertEquals(Podcasts, HomeView.PODCASTS.route())
        assertEquals(Podcasts, HomeView.PODCASTS_LATEST.route())
        assertEquals(Music(tab = "albums"), HomeView.MUSIC_ALBUMS.route())
        assertEquals(Music(tab = "artists"), HomeView.MUSIC_ARTISTS.route())
        assertEquals(Music(tab = "playlists"), HomeView.MUSIC_PLAYLISTS.route())
        assertEquals(MusicRequests, HomeView.REQUESTS.route())
        assertEquals(HomeView.entries.size, HomeView.entries.map { it.route() }.size)
    }

    // --- the per-section actions keep working inside rows ------------------------------------------------------------

    @Test fun clearOnARowHidesThatRowsEpisodesAndUndoBringsThemBack() = runTest {
        books.home.value = richHomeWithRows()
        val vm = vm().also { watch(it) }
        val messages = mutableListOf<HomeMessage>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.messages.collect { messages += it } }
        vm.clearEpisodes(vm.state.value.rows!!.single { it.kind == HomeKinds.NEW_EPISODES }.episodes.map { it.key })
        assertEquals(listOf("homeHide:e2,e3:true"), writer.calls)
        assertEquals(HOME_CLEARED, messages.single().text)
        vm.undo(messages.single().undo!!)
        assertEquals("homeHide:e2,e3:false", writer.calls.last())
    }

    @Test fun clearNewEpisodesWithRowsHidesTheEpisodesOfEveryNewEpisodesRow() = runTest {
        books.home.value = richHomeWithRows()
        val vm = vm().also { watch(it) }
        vm.clearNewEpisodes()
        assertEquals(listOf("homeHide:e2,e3:true"), writer.calls)
    }

    @Test fun markPlayedFindsAnEpisodeThatIsOnlyInARow() = runTest {
        books.home.value = HomeData(rows = customRows())
        val vm = vm().also { watch(it) }
        vm.markPlayed(listOf("e2"), played = true)
        assertEquals(FakeOutbox.ProgressWrite("e2", "episode", 2_760_000, 2_760_000, true), outbox.progress.single())
    }

    @Test fun theSelectableEpisodesAreThoseOnScreenInRows() = runTest {
        books.home.value = richHomeWithRows()
        val vm = vm().also { watch(it) }
        assertEquals(listOf("e2", "e3"), vm.state.value.selectableEpisodeIds)
        vm.selectFilter(HomeFilter.BOOKS)
        assertEquals(emptyList<String>(), vm.state.value.selectableEpisodeIds)
    }
}

/** A pinned "Books in progress" or "Finished books" view opens the Books list on that filter. */
@OptIn(ExperimentalCoroutinesApi::class)
class BooksFilterFromHomeTest {
    private val me = FakeMe(snapshot(libraries = listOf(library("lb", "book"))))
    private val repo = FakeBooksRepository()

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After fun tearDown() = Dispatchers.resetMain()

    @Test fun theRouteArgumentNamesTheFilter() {
        assertEquals(com.woodarddigital.soundbucket.core.database.dao.BookStatus.IN_PROGRESS, com.woodarddigital.soundbucket.books.booksStatusArg("inprogress"))
        assertEquals(com.woodarddigital.soundbucket.core.database.dao.BookStatus.FINISHED, com.woodarddigital.soundbucket.books.booksStatusArg("finished"))
        assertEquals(com.woodarddigital.soundbucket.core.database.dao.BookStatus.ALL, com.woodarddigital.soundbucket.books.booksStatusArg(null))
        assertEquals(com.woodarddigital.soundbucket.core.database.dao.BookStatus.ALL, com.woodarddigital.soundbucket.books.booksStatusArg("whatever"))
    }

    @Test fun theListOpensOnThatFilter() = runTest {
        val vm = com.woodarddigital.soundbucket.books.BooksViewModel(
            me, repo, com.woodarddigital.soundbucket.books.FakeUiPrefs(), FakeNetwork(), debounceMs = 250,
            initialStatus = com.woodarddigital.soundbucket.core.database.dao.BookStatus.IN_PROGRESS,
        )
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.state.collect { } }
        assertEquals(com.woodarddigital.soundbucket.core.database.dao.BookStatus.IN_PROGRESS, vm.state.value.status)
        assertEquals(com.woodarddigital.soundbucket.core.database.dao.BookStatus.IN_PROGRESS, repo.observedQueries.last().status)
    }
}
