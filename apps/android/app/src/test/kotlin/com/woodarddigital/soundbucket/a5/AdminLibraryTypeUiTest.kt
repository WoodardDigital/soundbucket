package com.woodarddigital.soundbucket.a5

import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.onNodeWithText
import com.woodarddigital.soundbucket.admin.AdminCommands
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import com.woodarddigital.soundbucket.admin.AdminContent
import com.woodarddigital.soundbucket.admin.AdminTab
import com.woodarddigital.soundbucket.admin.AdminTags
import com.woodarddigital.soundbucket.admin.AdminUiState
import com.woodarddigital.soundbucket.admin.NoAdminCommands
import com.woodarddigital.soundbucket.admin.libraryTypeLabel
import com.woodarddigital.soundbucket.core.data.AdminOverview
import com.woodarddigital.soundbucket.core.model.AdminLibrary
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Assert.assertEquals
import org.junit.Test

/** The admin library list shows each library's type as plain text: no control changes it after creation. */
class AdminLibraryTypeUiTest : ScreenshotTest() {
    private val c get() = screenshots.compose

    @Test fun listShowsTheTypeReadOnly() {
        val libs = listOf(
            AdminLibrary("b1", "Books", "book", "books/"),
            AdminLibrary("s1", "Messages", "sermon", "sermons/"),
            AdminLibrary("s2", "Old messages", "book", "old/", bookLayout = "sermons"),
        )
        val overview = AdminOverview(emptyList(), libs, emptyList(), emptyMap(), emptyMap())
        val state = AdminUiState(loading = false, overview = overview, tab = AdminTab.Libraries)
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1500)) { AdminContent(state, NoAdminCommands, {}) }
        c.mainClock.autoAdvance = true
        screenshots.settle()
        c.onNodeWithTag("${AdminTags.LibraryType}_b1").assertTextContains("Audiobooks", substring = true)
        c.onNodeWithTag("${AdminTags.LibraryType}_s1").assertTextContains("Sermons", substring = true)
        c.onNodeWithTag("${AdminTags.LibraryType}_s2").assertTextContains("Sermons", substring = true)
        // The old per-library Sermons switch is gone.
        assertEquals(0, c.onAllNodesWithText("Each file is its own book. Top folders are preachers.").fetchSemanticsNodes().size)
    }

    @Test fun fullRescanNeedsAConfirmAndIsNotOfferedForPodcasts() {
        val libs = listOf(
            AdminLibrary("b1", "Books", "book", "books/"),
            AdminLibrary("p1", "Shows", "podcast", "podcasts/"),
        )
        val calls = mutableListOf<Pair<String, Boolean>>()
        val vm = object : AdminCommands {
            override fun rescan(id: String, full: Boolean) { calls += id to full }
        }
        val overview = AdminOverview(emptyList(), libs, emptyList(), emptyMap(), emptyMap())
        val state = AdminUiState(loading = false, overview = overview, tab = AdminTab.Libraries)
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1500)) { AdminContent(state, vm, {}) }
        c.mainClock.autoAdvance = true
        screenshots.settle()
        assertEquals(0, c.onAllNodesWithTag("${AdminTags.FullRescan}_p1").fetchSemanticsNodes().size)
        c.onNodeWithTag("${AdminTags.FullRescan}_b1").performClick()
        screenshots.settle()
        c.onNodeWithText("Rescan every file?").assertExists()
        assertEquals(emptyList<Pair<String, Boolean>>(), calls)
        c.onNodeWithText("Start full rescan").performClick()
        screenshots.settle()
        assertEquals(listOf("b1" to true), calls)
    }

    @Test fun typeLabels() {
        assertEquals("Music", libraryTypeLabel("music"))
        assertEquals("Podcasts", libraryTypeLabel("podcast"))
        assertEquals("Audiobooks", libraryTypeLabel("book", "folders"))
    }
}
