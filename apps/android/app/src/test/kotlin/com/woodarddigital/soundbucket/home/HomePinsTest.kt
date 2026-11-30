package com.woodarddigital.soundbucket.home

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.woodarddigital.soundbucket.books.BookDetailContent
import com.woodarddigital.soundbucket.books.BookDetailPhase
import com.woodarddigital.soundbucket.books.BookDetailUiState
import com.woodarddigital.soundbucket.books.bookDetail
import com.woodarddigital.soundbucket.core.model.HomeKinds
import com.woodarddigital.soundbucket.core.model.HomeLayout
import com.woodarddigital.soundbucket.core.model.HomeRow
import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.music.AlbumContent
import com.woodarddigital.soundbucket.music.AlbumUiState
import com.woodarddigital.soundbucket.music.DetailState
import com.woodarddigital.soundbucket.music.PlaylistContent
import com.woodarddigital.soundbucket.music.PlaylistPageTags
import com.woodarddigital.soundbucket.music.PlaylistUiState
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import com.woodarddigital.soundbucket.screenshot.flush
import com.woodarddigital.soundbucket.screenshot.tap
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import com.woodarddigital.soundbucket.music.MusicFixtures as F

/** "Pin to Home" and "Unpin from Home" in the menus of the detail screens, over a fake that behaves like the server. */
class HomePinsTest : ScreenshotTest() {
    private val pins = FakeHomePins()

    private fun show(content: @androidx.compose.runtime.Composable () -> Unit) {
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1700)) {
            CompositionLocalProvider(LocalHomePins provides pins) { content() }
        }
        screenshots.flush()
    }

    private fun entry() = screenshots.compose.onNodeWithTag(PinToHomeTags.Entry)

    @Test fun anAlbumPinsToHomeAndThenOffersUnpin() {
        show { AlbumContent(AlbumUiState(DetailState.Ready(F.albumDetail)), {}, {}, {}, {}, {}, {}) }
        assertTrue("the screen reads the layout when it opens", pins.refreshes >= 1)
        screenshots.tap(PinToHomeTags.More)
        entry().assertExists()
        screenshots.compose.onNodeWithText("Pin to Home").assertExists()
        screenshots.tap(PinToHomeTags.Entry)
        assertEquals("pin:album:${F.albumDetail.id}:null", pins.layouts.calls.last())
        assertEquals(listOf(HOME_PINNED), pins.said)

        screenshots.tap(PinToHomeTags.More)
        screenshots.compose.onNodeWithText("Unpin from Home").assertExists()
        screenshots.tap(PinToHomeTags.Entry)
        assertEquals("unpin:album:${F.albumDetail.id}:null", pins.layouts.calls.last())
        assertEquals(listOf(HOME_PINNED, HOME_UNPINNED), pins.said)
    }

    @Test fun aSmartPlaylistHasItInItsOwnMenu() {
        show { PlaylistContent(PlaylistUiState(DetailState.Ready(F.smartPlaylist)), {}, {}, {}, {}) }
        screenshots.tap(PlaylistPageTags.More)
        screenshots.compose.onNodeWithText("Edit rules").assertExists()
        screenshots.compose.onNodeWithText("Pin to Home").assertExists()
        screenshots.tap(PinToHomeTags.Entry)
        assertEquals("pin:playlist:${F.smartPlaylist.id}:null", pins.layouts.calls.last())
    }

    @Test fun aManualPlaylistToo() {
        show { PlaylistContent(PlaylistUiState(DetailState.Ready(F.manualPlaylist)), {}, {}, {}, {}) }
        screenshots.tap(PlaylistPageTags.More)
        screenshots.tap(PinToHomeTags.Entry)
        assertEquals("pin:playlist:${F.manualPlaylist.id}:null", pins.layouts.calls.last())
    }

    @Test fun aBookPinsFromItsTopBar() {
        val detail = bookDetail()
        show { BookDetailContent(BookDetailUiState(BookDetailPhase.Content, null, detail, true)) }
        screenshots.tap(PinToHomeTags.More)
        screenshots.tap(PinToHomeTags.Entry)
        assertEquals("pin:book:${detail.id}:null", pins.layouts.calls.last())
        assertEquals(listOf(HOME_PINNED), pins.said)
    }

    @Test fun aBookAlreadyPinnedOffersUnpin() {
        val detail = bookDetail()
        pins.layouts.server = pins.layouts.server.copy(
            layout = HomeLayout(1, listOf(HomeRow("p", HomeKinds.PINNED, pins = listOf(Pin.book(detail.id))))),
        )
        show { BookDetailContent(BookDetailUiState(BookDetailPhase.Content, null, detail, true)) }
        screenshots.tap(PinToHomeTags.More)
        screenshots.compose.onNodeWithText("Unpin from Home").assertExists()
    }

    @Test fun withoutHomePinsNoScreenDrawsTheButton() {
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1700)) {
            AlbumContent(AlbumUiState(DetailState.Ready(F.albumDetail)), {}, {}, {}, {}, {}, {})
        }
        screenshots.flush()
        assertEquals(0, screenshots.compose.onAllNodesWithTag(PinToHomeTags.More).fetchSemanticsNodes().size)
    }
}

/** The real [AppHomePins]: what it pins, what it says, and what it does when the server says no. */
@OptIn(ExperimentalCoroutinesApi::class)
class AppHomePinsTest {
    private val layouts = FakeHomeLayoutRepository()
    private val said = mutableListOf<String>()

    private fun TestScopeHolder.pins() = AppHomePins(layouts, { said += it }, scope)

    private class TestScopeHolder(val scope: CoroutineScope)

    private fun holder() = TestScopeHolder(CoroutineScope(SupervisorJob() + Dispatchers.Unconfined))

    @Test fun pinThenUnpinSaysBothAndTracksTheKey() = runTest {
        val pins = holder().pins()
        val flow = mutableListOf<Boolean>()
        val job = backgroundScope.let {
            it.launch(UnconfinedTestDispatcher(testScheduler)) { pins.pinned(Pin.genre("g1")).collect { v -> flow += v } }
        }
        pins.refresh()
        pins.toggle(Pin.genre("g1"))
        pins.toggle(Pin.genre("g1"))
        assertEquals(listOf("pin:genre:g1:null", "unpin:genre:g1:null"), layouts.calls.filter { it.startsWith("pin") || it.startsWith("unpin") })
        assertEquals(listOf(HOME_PINNED, HOME_UNPINNED), said)
        assertEquals(listOf(false, true, false), flow)
        job.cancel()
    }

    @Test fun aRefusalIsSaidInTheAppsOwnWords() = runTest {
        val pins = holder().pins()
        layouts.failure = FakeHomeLayoutRepository.apiError("row_full")
        pins.toggle(Pin.liked())
        layouts.failure = FakeHomeLayoutRepository.apiError("layout_full")
        pins.toggle(Pin.liked())
        layouts.failure = FakeHomeLayoutRepository.offline()
        pins.toggle(Pin.liked())
        assertEquals(
            listOf("That row is full.", "Home has no room for another row.", "Can't reach the server. Check your connection."),
            said,
        )
    }

    @Test fun refreshOfflineIsQuiet() = runTest {
        val pins = holder().pins()
        layouts.failure = FakeHomeLayoutRepository.offline()
        pins.refresh()
        assertTrue(said.isEmpty())
    }
}
