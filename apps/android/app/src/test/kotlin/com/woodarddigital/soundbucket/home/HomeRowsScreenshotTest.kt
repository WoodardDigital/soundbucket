package com.woodarddigital.soundbucket.home

import com.woodarddigital.soundbucket.core.model.HomeKinds
import com.woodarddigital.soundbucket.core.model.HomeLayout
import com.woodarddigital.soundbucket.core.model.HomeRow
import com.woodarddigital.soundbucket.core.model.HomeView
import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import kotlinx.coroutines.runBlocking
import org.junit.Test

/** Home drawn from the member's rows, and the Customize editor, in the palettes, from fake state. */
class HomeRowsScreenshotTest : ScreenshotTest() {
    private val all = listOf(HomeFilter.ALL, HomeFilter.BOOKS, HomeFilter.MUSIC, HomeFilter.PODCASTS)
    private val tall = ScreenSize.phoneTall(2100)
    private val twoThemes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight)

    private fun state(rows: List<com.woodarddigital.soundbucket.core.model.HomeResolvedRow>?, filter: HomeFilter = HomeFilter.ALL) =
        HomeUiState(
            "Good evening", "A", HomePhase.Content, filter, all, true,
            runBlocking { buildFeed(richHomeWithRows(rows), { _, _ -> 12 }, NOW) },
        )

    @Test fun rows() = screenshots.assertScreen("home_rows", size = tall) { HomeContent(state(customRows())) }

    @Test fun rowsTablet() = screenshots.assertScreen("home_rows", themes = twoThemes, size = ScreenSize.Tablet) {
        HomeContent(state(customRows()))
    }

    @Test fun rowsUnderTheMusicChip() = screenshots.assertScreen("home_rows_music", themes = twoThemes, size = tall) {
        HomeContent(state(customRows(), HomeFilter.MUSIC))
    }

    @Test fun noRowsAtAll() = screenshots.assertScreen("home_rows_empty", themes = twoThemes) { HomeContent(state(emptyList())) }

    /** An older server: no `rows`, so no pencil and today's four sections. */
    @Test fun withoutRowsThereIsNoPencil() = screenshots.assertScreen("home_rows_legacy", themes = listOf(ScreenshotTheme.Modern), size = tall) {
        HomeContent(state(null))
    }
}

class CustomizeScreenshotTest : ScreenshotTest() {
    private val twoThemes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight)
    private val tall = ScreenSize.phoneTall(1500)

    private val layout = HomeLayout(
        1,
        listOf(
            HomeRow("shortcuts", HomeKinds.SHORTCUTS),
            HomeRow("p1", HomeKinds.PINNED, title = "Favorites", pins = listOf(Pin.book("b3"), Pin.album("a1"), Pin.liked(), Pin.view(HomeView.REQUESTS))),
            HomeRow("continue", HomeKinds.CONTINUE, limit = 5),
            HomeRow("new_episodes", HomeKinds.NEW_EPISODES, hidden = true),
            HomeRow("recently_added", HomeKinds.RECENTLY_ADDED, title = "Fresh finds"),
        ),
    )
    private val names = mapOf("book:b3" to "The Odyssey", "album:a1" to "Nocturnes")

    private fun state(
        phase: CustomizePhase = CustomizePhase.Ready,
        editing: String? = null,
        picking: Boolean = false,
        error: String? = null,
        draft: HomeLayout = layout,
    ) = CustomizeUiState(
        phase = phase, draft = draft, dirty = true, editingRowId = editing, picking = picking, names = names, error = error,
        local = localEntries("", listOf(Triple("lm", "Music", "music"), Triple("lb", "Audiobooks", "book"))),
        found = listOf(PickerEntry(Pin.book("b9"), "Dracula", "Book · Bram Stoker"), PickerEntry(Pin.album("a7"), "Goldberg Variations", "Album · Glenn Gould")),
    )

    @Test fun rows() = screenshots.assertScreen("customize_rows", size = tall) { CustomizeContent(state()) }

    @Test fun rowsTablet() = screenshots.assertScreen("customize_rows", themes = twoThemes, size = ScreenSize.Tablet) { CustomizeContent(state()) }

    @Test fun withAnError() = screenshots.assertScreen("customize_error", themes = twoThemes, size = tall) {
        CustomizeContent(state(error = "Home couldn't be saved. Check the row names and try again."))
    }

    @Test fun aFullHome() = screenshots.assertScreen("customize_full", themes = listOf(ScreenshotTheme.Modern), size = ScreenSize.phoneTall(3000)) {
        CustomizeContent(state(draft = HomeLayout(1, List(20) { HomeRow("r$it", HomeKinds.RECENTLY_ADDED) })))
    }

    @Test fun pins() = screenshots.assertScreen("customize_pins", themes = twoThemes) { CustomizeContent(state(editing = "p1")) }

    @Test fun noPinsYet() = screenshots.assertScreen("customize_pins_empty", themes = listOf(ScreenshotTheme.Modern)) {
        CustomizeContent(state(editing = "p1", draft = HomeLayout(1, listOf(HomeRow("p1", HomeKinds.PINNED, pins = emptyList())))))
    }

    @Test fun picker() = screenshots.assertScreen("customize_picker", themes = twoThemes, size = ScreenSize.phoneTall(1400)) {
        CustomizeContent(state(editing = "p1", picking = true))
    }

    @Test fun loading() = screenshots.assertScreen("customize_loading", themes = listOf(ScreenshotTheme.Modern)) {
        CustomizeContent(state(phase = CustomizePhase.Loading))
    }

    @Test fun offline() = screenshots.assertScreen("customize_failed", themes = listOf(ScreenshotTheme.Modern)) {
        CustomizeContent(state(phase = CustomizePhase.Failed("Can't reach the server. Check your connection.")))
    }
}
