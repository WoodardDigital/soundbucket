package com.woodarddigital.soundbucket.home

import com.woodarddigital.soundbucket.books.FakeBooksRepository
import com.woodarddigital.soundbucket.books.FakeMe
import com.woodarddigital.soundbucket.books.FakeNetwork
import com.woodarddigital.soundbucket.books.library
import com.woodarddigital.soundbucket.books.snapshot
import com.woodarddigital.soundbucket.core.data.HomeData
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.books.FakeOutbox
import com.woodarddigital.soundbucket.core.model.ShortcutTile
import com.woodarddigital.soundbucket.core.model.UserPreferences
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class HomeViewModelTest {
    private val me = FakeMe(snapshot(libraries = listOf(library("lb", "book"), library("lm", "music"), library("lp", "podcast"))))
    private val books = FakeBooksRepository()
    private val network = FakeNetwork()

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After fun tearDown() = Dispatchers.resetMain()

    private val writer = com.woodarddigital.soundbucket.music.RecordingWriter()
    private val outbox = com.woodarddigital.soundbucket.books.FakeOutbox()

    private fun vm() = HomeViewModel(me, books, network, writer, outbox) { NOW }

    private fun kotlinx.coroutines.test.TestScope.watch(vm: HomeViewModel) {
        vm.state.let { s -> backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { s.collect { } } }
    }

    @Test fun `opening refreshes me and home without forcing`() = runTest {
        books.home.value = richHome()
        val vm = vm().also { watch(it) }
        assertEquals(listOf(false), books.homeRefreshes)
        assertEquals(listOf(false), me.refreshCalls)
        assertEquals(HomePhase.Content, vm.state.value.phase)
        assertEquals("A", vm.state.value.initial)
    }

    @Test fun `pull to refresh forces home and me`() = runTest {
        books.home.value = richHome()
        val vm = vm().also { watch(it) }
        vm.refresh(force = true)
        assertEquals(listOf(false, true), books.homeRefreshes)
        assertEquals(listOf(false, true), me.refreshCalls)
        assertEquals(false, vm.state.value.refreshing)
    }

    @Test fun `nothing cached and the first load pending is loading`() = runTest {
        val gate = kotlinx.coroutines.CompletableDeferred<RefreshResult>()
        val slow = object : com.woodarddigital.soundbucket.core.data.BooksRepository by books {
            override suspend fun refreshHome(force: Boolean): RefreshResult = gate.await()
        }
        me.flow.value = snapshot(libraries = listOf(library("lb", "book"), library("lm", "music")))
        val vm = HomeViewModel(me, slow, network, writer, outbox) { NOW }.also { watch(it) }
        assertEquals(HomePhase.Loading, vm.state.value.phase)
        gate.complete(RefreshResult.Ok())
        books.home.value = HomeData()
        assertEquals(HomePhase.Scanning, vm.state.value.phase)
    }

    @Test fun `offline with nothing cached says nothing is saved`() = runTest {
        books.homeResult = RefreshResult.Offline
        val vm = vm().also { watch(it) }
        assertEquals(HomePhase.OfflineEmpty, vm.state.value.phase)
        assertEquals("You're offline and nothing is saved on this phone yet.", HOME_OFFLINE_EMPTY)
    }

    @Test fun `offline keeps cached rows and shows a banner`() = runTest {
        books.home.value = richHome()
        books.homeResult = RefreshResult.Offline
        val vm = vm().also { watch(it) }
        val state = vm.state.value
        assertEquals(HomePhase.Content, state.phase)
        assertEquals(HomeBanner(HOME_BANNER_OFFLINE, SbBannerKind.Offline), state.banner)
        assertEquals(3, state.feed.continueCards.size)
    }

    @Test fun `no banner of its own when the phone has no network`() = runTest {
        network.flow.value = false
        books.home.value = richHome()
        books.homeResult = RefreshResult.Offline
        val vm = vm().also { watch(it) }
        assertNull(vm.state.value.banner)
    }

    @Test fun `server error with nothing cached is the error state`() = runTest {
        books.homeResult = RefreshResult.Error("server_error", "boom", 500)
        val vm = vm().also { watch(it) }
        assertEquals(HomePhase.Error, vm.state.value.phase)
    }

    @Test fun `server error keeps cached rows and shows an error banner`() = runTest {
        books.home.value = richHome()
        books.homeResult = RefreshResult.Error("server_error", "boom", 500)
        val vm = vm().also { watch(it) }
        assertEquals(HomePhase.Content, vm.state.value.phase)
        assertEquals(SbBannerKind.Error, vm.state.value.banner?.kind)
    }

    @Test fun `try again forces a refresh and recovers`() = runTest {
        books.homeResult = RefreshResult.Error("server_error", "boom", 500)
        val vm = vm().also { watch(it) }
        books.homeResult = RefreshResult.Ok()
        books.home.value = richHome()
        vm.refresh(force = true)
        assertEquals(listOf(false, true), books.homeRefreshes)
        assertEquals(HomePhase.Content, vm.state.value.phase)
        assertNull(vm.state.value.banner)
    }

    @Test fun `coming back online after a failed load fetches again`() = runTest {
        network.flow.value = false
        books.homeResult = RefreshResult.Offline
        vm().also { watch(it) }
        books.homeResult = RefreshResult.Ok()
        network.flow.value = true
        assertEquals(listOf(false, false), books.homeRefreshes)
    }

    @Test fun `an account with no libraries sees the ask-an-admin message`() = runTest {
        me.flow.value = snapshot(libraries = emptyList())
        books.home.value = HomeData()
        val vm = vm().also { watch(it) }
        assertEquals(HomePhase.NoLibraries, vm.state.value.phase)
    }

    @Test fun `an account whose libraries are all hidden is told so, not to ask an admin`() = runTest {
        me.flow.value = snapshot(libraries = emptyList()).copy(hiddenLibraries = listOf(library("ls", "sermon")))
        books.home.value = HomeData()
        val vm = vm().also { watch(it) }
        assertEquals(HomePhase.AllHidden, vm.state.value.phase)
    }

    @Test fun `an empty home with no podcast library is scanning but not with one`() = runTest {
        books.home.value = HomeData()
        me.flow.value = snapshot(libraries = listOf(library("lb", "book")))
        val vm = vm().also { watch(it) }
        assertEquals(HomePhase.Scanning, vm.state.value.phase)
        me.flow.value = snapshot(libraries = listOf(library("lb", "book"), library("lp", "podcast")))
        assertEquals(HomePhase.Content, vm.state.value.phase)
    }

    @Test fun `the default chip comes from preferences when it is offered`() = runTest {
        me.flow.value = snapshot(
            libraries = listOf(library("lb", "book"), library("lm", "music")),
            preferences = UserPreferences(homeFilter = "music"),
        )
        books.home.value = richHome()
        val vm = vm().also { watch(it) }
        assertEquals(HomeFilter.MUSIC, vm.state.value.filter)
        assertTrue(vm.state.value.showChips)
        assertEquals(listOf(HomeFilter.ALL, HomeFilter.BOOKS, HomeFilter.MUSIC), vm.state.value.offered)
    }

    @Test fun `a default chip that is not offered falls back to All`() = runTest {
        me.flow.value = snapshot(libraries = listOf(library("lb", "book")), preferences = UserPreferences(homeFilter = "podcasts"))
        books.home.value = richHome()
        val vm = vm().also { watch(it) }
        assertEquals(HomeFilter.ALL, vm.state.value.filter)
        // A books-only account has nothing to filter, so no chips.
        assertEquals(false, vm.state.value.showChips)
    }

    @Test fun `picking a chip overrides the default`() = runTest {
        me.flow.value = snapshot(
            libraries = listOf(library("lb", "book"), library("lm", "music")),
            preferences = UserPreferences(homeFilter = "music"),
        )
        books.home.value = richHome()
        val vm = vm().also { watch(it) }
        vm.selectFilter(HomeFilter.BOOKS)
        assertEquals(HomeFilter.BOOKS, vm.state.value.filter)
    }

    @Test fun `podcasts switched off hides the Podcasts chip`() = runTest {
        me.flow.value = snapshot(
            libraries = listOf(library("lb", "book"), library("lp", "podcast")),
            podcastsDisabled = true,
        )
        books.home.value = richHome()
        val vm = vm().also { watch(it) }
        assertEquals(listOf(HomeFilter.ALL, HomeFilter.BOOKS), vm.state.value.offered)
        assertEquals(false, vm.state.value.showChips)
    }

    @Test fun `continue cards read like the web`() = runTest {
        books.home.value = richHome()
        books.chapterByBook["b1"] = 34
        val vm = vm().also { watch(it) }
        val cards = vm.state.value.feed.continueCards
        assertEquals("Chapter 34 · 4h 24m left", cards[0].subtitle)
        assertEquals(62, cards[0].percent)
        assertEquals("Field Notes · 28 min left", cards[1].subtitle)
        assertEquals(true, cards[1].isEpisode)
        assertEquals("pod-field-notes", cards[1].targetId)
        // No cached chapters for b2: the percentage stands in.
        assertEquals("11% · 17h 21m left", cards[2].subtitle)
    }

    @Test fun `recent cards and tiles carry the kind line and the target`() = runTest {
        books.home.value = richHome()
        val feed = vm().also { watch(it) }.state.value.feed
        assertEquals("Audiobook · Homer", feed.recent[0].subtitle)
        assertEquals("Album · Chopin", feed.recent[1].subtitle)
        assertEquals(listOf("playlist", "album", "liked", "book"), feed.tiles.map { it.kind })
        assertEquals("Field Notes · Today · 46 min", feed.newEpisodes[0].meta)
        assertEquals("Load Path · Yesterday · 1 hr 4 min", feed.newEpisodes[1].meta)
    }

    @Test fun `mark played writes finished progress and undo puts the old progress back`() = runTest {
        books.home.value = richHome()
        val vm = vm().also { watch(it) }
        val messages = mutableListOf<HomeMessage>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.messages.collect { messages += it } }
        vm.markPlayed(listOf("e1", "e2", "nope"), played = true)
        assertEquals(
            listOf(
                FakeOutbox.ProgressWrite("e1", "episode", 2_760_000, 2_760_000, true),
                FakeOutbox.ProgressWrite("e2", "episode", 2_760_000, 2_760_000, true),
            ),
            outbox.progress,
        )
        val message = messages.single()
        assertEquals("Marked 2 as played", message.text)
        vm.undo(message.undo!!)
        assertEquals(
            listOf(
                FakeOutbox.ProgressWrite("e1", "episode", 1_100_000, 2_760_000, false),
                FakeOutbox.ProgressWrite("e2", "episode", 0, 2_760_000, false),
            ),
            outbox.progress.drop(2),
        )
    }

    @Test fun `mark unplayed goes back to the start`() = runTest {
        books.home.value = richHome()
        val vm = vm().also { watch(it) }
        val messages = mutableListOf<HomeMessage>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.messages.collect { messages += it } }
        vm.markPlayed(listOf("e1"), played = false)
        assertEquals(FakeOutbox.ProgressWrite("e1", "episode", 0, 2_760_000, false), outbox.progress.single())
        assertEquals("Marked as unplayed", messages.single().text)
    }

    @Test fun `remove from home and clear hide episodes and undo brings them back`() = runTest {
        books.home.value = richHome()
        val vm = vm().also { watch(it) }
        val messages = mutableListOf<HomeMessage>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.messages.collect { messages += it } }
        vm.removeFromHome(listOf("e1"))
        vm.clearNewEpisodes()
        assertEquals(listOf("homeHide:e1:true", "homeHide:e2,e3:true"), writer.calls)
        assertEquals(listOf("Removed from Home", HOME_CLEARED), messages.map { it.text })
        vm.undo(messages[1].undo!!)
        assertEquals("homeHide:e2,e3:false", writer.calls.last())
    }

    @Test fun `a playlist tile carries its cover album`() = runTest {
        books.home.value = richHome().copy(
            shortcuts = listOf(ShortcutTile("playlist", "pl1", "Road trip", coverHash = "h1", coverAlbumId = "a1")),
        )
        val tile = vm().also { watch(it) }.state.value.feed.tiles.single()
        assertEquals("a1", tile.coverAlbumId)
        assertEquals("h1", tile.coverHash)
    }

    @Test fun `chips hide and show rows exactly as the web`() = runTest {
        books.home.value = richHome()
        val state = vm().also { watch(it) }.state.value
        val all = state.copy(filter = HomeFilter.ALL)
        assertEquals(3, all.continueCards.size)
        assertEquals(2, all.newEpisodes.size)
        assertEquals(4, all.recent.size)
        assertEquals(4, all.tiles.size)

        val booksOnly = state.copy(filter = HomeFilter.BOOKS)
        assertEquals(listOf(false, false), booksOnly.continueCards.map { it.isEpisode })
        assertEquals(0, booksOnly.newEpisodes.size)
        assertTrue(booksOnly.recent.all { it.isBook })
        assertEquals(0, booksOnly.tiles.size)
        assertEquals(false, booksOnly.showTiles)

        val music = state.copy(filter = HomeFilter.MUSIC)
        assertEquals(0, music.continueCards.size)
        assertEquals(0, music.newEpisodes.size)
        assertTrue(music.recent.none { it.isBook })
        assertEquals(listOf("playlist", "album", "liked"), music.tiles.map { it.kind })

        val pods = state.copy(filter = HomeFilter.PODCASTS)
        assertEquals(listOf(true), pods.continueCards.map { it.isEpisode })
        assertEquals(2, pods.newEpisodes.size)
        assertEquals(0, pods.recent.size)
        assertEquals(0, pods.tiles.size)
    }

    @Test fun `the greeting follows the hour`() {
        val state = HomeUiState(greeting = com.woodarddigital.soundbucket.core.designsystem.greeting(9))
        assertEquals("Good morning", state.greeting)
    }
}
