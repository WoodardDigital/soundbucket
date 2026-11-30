package com.woodarddigital.soundbucket.home

import com.woodarddigital.soundbucket.books.FakeBooksRepository
import com.woodarddigital.soundbucket.books.FakeMe
import com.woodarddigital.soundbucket.books.library
import com.woodarddigital.soundbucket.books.snapshot
import com.woodarddigital.soundbucket.core.data.SearchSection
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ArtistRef
import com.woodarddigital.soundbucket.core.model.ArtistSummary
import com.woodarddigital.soundbucket.core.model.GenreSummary
import com.woodarddigital.soundbucket.core.model.HOME_MAX_PINS
import com.woodarddigital.soundbucket.core.model.HomeKinds
import com.woodarddigital.soundbucket.core.model.HomeLayout
import com.woodarddigital.soundbucket.core.model.HomeRow
import com.woodarddigital.soundbucket.core.model.MusicSearchResponse
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.search.FakeSearchRepository
import com.woodarddigital.soundbucket.search.results
import kotlin.random.Random
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class CustomizeViewModelTest {
    private val layouts = FakeHomeLayoutRepository()
    private val search = FakeSearchRepository()
    private val me = FakeMe(snapshot(libraries = listOf(library("lb", "book", "Audiobooks"), library("lm", "music", "Music"))))
    private val books = FakeBooksRepository()

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After fun tearDown() = Dispatchers.resetMain()

    private fun vm() = CustomizeViewModel(layouts, search, me, books, Random(3), debounceMs = 250)

    private fun CustomizeViewModel.rows() = state.value.draft.rows

    @Test fun openingLoadsTheLayoutFreshAndStartsClean() = runTest {
        val vm = vm()
        assertEquals(listOf("load:true"), layouts.calls)
        assertEquals(CustomizePhase.Ready, vm.state.value.phase)
        assertEquals(listOf("shortcuts", "continue", "new_episodes", "recently_added"), vm.rows().map { it.id })
        assertFalse(vm.state.value.dirty)
    }

    @Test fun anOfflineOpenFailsWithTheAppsOwnSentenceAndRetries() = runTest {
        layouts.failure = FakeHomeLayoutRepository.offline()
        val vm = vm()
        assertEquals(CustomizePhase.Failed("Can't reach the server. Check your connection."), vm.state.value.phase)
        layouts.failure = null
        vm.load()
        assertEquals(CustomizePhase.Ready, vm.state.value.phase)
    }

    @Test fun reorderHideStepAndRenameEditTheDraftOnly() = runTest {
        val vm = vm()
        vm.moveRowDown("shortcuts")
        vm.toggleHidden("continue")
        vm.stepLimit("new_episodes", 1)
        vm.rename("recently_added", "Fresh")
        val rows = vm.rows()
        assertEquals(listOf("continue", "shortcuts", "new_episodes", "recently_added"), rows.map { it.id })
        assertEquals(true, rows[0].hidden)
        assertEquals(11, rows[2].limit)
        assertEquals("Fresh", rows[3].title)
        assertTrue(vm.state.value.dirty)
        assertTrue("nothing was saved", layouts.saved.isEmpty())
        vm.moveRowUp("shortcuts")
        assertEquals("shortcuts", vm.rows()[0].id)
    }

    @Test fun addingRowsStopsAtTwenty() = runTest {
        val vm = vm()
        repeat(30) { vm.addRow(HomeKinds.CONTINUE) }
        assertEquals(20, vm.rows().size)
        assertEquals(20, vm.rows().map { it.id }.toSet().size)
    }

    @Test fun aNewPinnedRowStartsEmptyAndADeletedOneIsGone() = runTest {
        val vm = vm()
        vm.addRow(HomeKinds.PINNED)
        val row = vm.rows().last()
        assertEquals(emptyList<Pin>(), row.pins)
        vm.editPins(row.id)
        assertEquals(row.id, vm.state.value.editingRowId)
        vm.deleteRow(row.id)
        assertEquals(4, vm.rows().size)
        assertNull(vm.state.value.editingRowId)
    }

    @Test fun thePinPickerAddsMovesAndRemovesPinsAndStopsAtThirty() = runTest {
        val vm = vm()
        vm.addRow(HomeKinds.PINNED)
        val id = vm.rows().last().id
        vm.editPins(id)
        vm.openPicker()
        assertTrue(vm.state.value.picking)
        vm.addPin(PickerEntry(Pin.book("b1"), "Dracula", "Book"))
        vm.addPin(PickerEntry(Pin.liked(), "Liked songs", "Playlist"))
        vm.addPin(PickerEntry(Pin.book("b1"), "Dracula", "Book"))
        assertEquals(listOf("book:b1", "liked"), vm.rows().last().pins!!.map { it.key })
        assertEquals("Dracula", vm.state.value.label(Pin.book("b1")))
        assertFalse("a pin already in the row is not offered again", vm.state.value.entries.any { it.pin.key == "liked" })
        vm.movePinDown(id, 0)
        assertEquals(listOf("liked", "book:b1"), vm.rows().last().pins!!.map { it.key })
        vm.removePin(id, Pin.liked())
        assertEquals(listOf("book:b1"), vm.rows().last().pins!!.map { it.key })
        repeat(40) { vm.addPin(PickerEntry(Pin.album("a$it"), "Album $it", "Album")) }
        assertEquals(HOME_MAX_PINS, vm.rows().last().pins!!.size)
        assertTrue(vm.pinsFull)
    }

    @Test fun backClosesThePickerThenThePinsThenTheList() = runTest {
        val vm = vm()
        vm.addRow(HomeKinds.PINNED)
        vm.editPins(vm.rows().last().id)
        vm.openPicker()
        assertTrue(vm.back())
        assertFalse(vm.state.value.picking)
        assertNotNull(vm.state.value.editingRowId)
        assertTrue(vm.back())
        assertNull(vm.state.value.editingRowId)
        assertFalse(vm.back())
    }

    @Test fun savingSendsTheDraftAsItIsAndSaysSo() = runTest {
        val vm = vm()
        val said = mutableListOf<CustomizeDone>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.done.collect { said += it } }
        vm.toggleHidden("continue")
        vm.addRow(HomeKinds.PINNED)
        vm.save()
        assertEquals(1, layouts.saved.size)
        val sent = layouts.saved.single()
        assertEquals(true, sent.rows[1].hidden)
        assertEquals(emptyList<Pin>(), sent.rows.last().pins)
        assertEquals(listOf(CustomizeDone("Home updated")), said)
        assertFalse(vm.state.value.dirty)
        assertFalse(vm.state.value.saving)
    }

    @Test fun aRefusedSaveKeepsTheDraftAndShowsTheServersReason() = runTest {
        val vm = vm()
        vm.toggleHidden("continue")
        layouts.failure = FakeHomeLayoutRepository.apiError("invalid_layout", 400)
        vm.save()
        assertEquals("Home couldn't be saved. Check the row names and try again.", vm.state.value.error)
        assertTrue(vm.state.value.dirty)
        assertEquals(true, vm.rows()[1].hidden)
        layouts.failure = null
        vm.save()
        assertNull(vm.state.value.error)
    }

    @Test fun resetAsksFirstThenDeletesTheLayout() = runTest {
        val vm = vm()
        val said = mutableListOf<CustomizeDone>()
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.done.collect { said += it } }
        vm.toggleHidden("continue")
        vm.askReset()
        assertTrue(vm.state.value.confirmReset)
        vm.cancelReset()
        assertFalse("cancelling changes nothing", layouts.calls.contains("reset"))
        vm.askReset()
        vm.reset()
        assertTrue(layouts.calls.contains("reset"))
        assertEquals(listOf(CustomizeDone("Home reset")), said)
    }

    @Test fun theSentencesForTheNewServerCodes() = runTest {
        val vm = vm()
        vm.toggleHidden("continue")
        mapOf(
            "row_full" to "That row is full.",
            "layout_full" to "Home has no room for another row.",
            "row_not_found" to "That row no longer exists. Open Customize and try again.",
        ).forEach { (code, text) ->
            layouts.failure = FakeHomeLayoutRepository.apiError(code)
            vm.save()
            assertEquals(text, vm.state.value.error)
        }
    }

    @Test fun theFixedChoicesAndLibrariesNeedNoSearch() = runTest {
        val vm = vm()
        vm.addRow(HomeKinds.PINNED)
        vm.editPins(vm.rows().last().id)
        vm.openPicker()
        val keys = vm.state.value.entries.map { it.pin.key }
        assertTrue("liked" in keys)
        assertEquals(9, keys.count { it.startsWith("view:") })
        assertTrue("library:lm" in keys && "library:lb" in keys)
        vm.setQuery("music")
        assertEquals(listOf("library:lm"), vm.state.value.entries.map { it.pin.key }.filter { it.startsWith("library") })
        assertTrue(search.searched.isEmpty())
        vm.setQuery("liked")
        assertEquals(listOf("liked"), vm.state.value.entries.map { it.pin.key })
    }

    @Test fun searchingFindsEveryKindOfThingAfterTheDebounce() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        Dispatchers.setMain(dispatcher)
        search.answer = { term ->
            results(
                term,
                music = SearchSection.Found(
                    MusicSearchResponse(
                        albums = listOf(AlbumSummary(id = "a1", libraryId = "lm", title = "Nocturnes", albumArtist = ArtistRef("x", "Chopin"))),
                        artists = listOf(ArtistSummary("ar1", "lm", "Chopin")),
                        playlists = listOf(PlaylistSummary("pl1", "Night"), PlaylistSummary("lk", "Liked", kind = "liked")),
                        genres = listOf(GenreSummary("g1", "lm", "Classical")),
                    ),
                ),
            )
        }
        val vm = vm()
        advanceUntilIdle()
        vm.addRow(HomeKinds.PINNED)
        vm.editPins(vm.rows().last().id)
        vm.openPicker()
        vm.setQuery("n")
        advanceUntilIdle()
        assertTrue("one letter does not search", search.searched.isEmpty())
        vm.setQuery("no")
        vm.setQuery("noc")
        advanceUntilIdle()
        assertEquals("only the last term is searched", listOf("noc"), search.searched)
        val keys = vm.state.value.entries.map { it.pin.key }
        listOf("book:b1", "album:a1", "artist:ar1", "playlist:pl1", "genre:g1").forEach { assertTrue(it in keys) }
        assertFalse("Liked songs is the fixed entry, not a search hit", "playlist:lk" in keys)
        assertEquals("Album · Chopin", vm.state.value.entries.first { it.pin.key == "album:a1" }.sub)
    }

    @Test fun pinsAreNamedFromTheCardsHomeShows() = runTest {
        books.home.value = richHomeWithRows()
        val vm = vm()
        assertEquals("The Odyssey", vm.state.value.label(Pin.book("b3")))
        assertEquals("Nocturnes", vm.state.value.label(Pin.album("a1")))
        assertEquals("Liked songs", vm.state.value.label(Pin.liked()))
        assertEquals("Books in progress", vm.state.value.label(Pin.view(com.woodarddigital.soundbucket.core.model.HomeView.BOOKS_IN_PROGRESS)))
        assertEquals("Book", vm.state.value.label(Pin.book("unknown")))
    }

    @Test fun aLayoutWithAnUnknownKindSurvivesTheEditor() = runTest {
        layouts.server = layouts.server.copy(layout = HomeLayout(1, listOf(HomeRow("f", "from_the_future", limit = 3))))
        val vm = vm()
        vm.rename("f", "Future")
        vm.save()
        assertEquals("from_the_future", layouts.saved.single().rows.single().kind)
    }
}
