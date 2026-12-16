package com.woodarddigital.soundbucket.shell

import com.woodarddigital.soundbucket.core.model.MeLibrary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NavDestinationsPolicyTest {
    private val base = listOf(MainTab.Home, MainTab.Books, MainTab.Music, MainTab.Podcasts, MainTab.Library)

    @Test fun memberSeesFiveTabsInOrder() {
        assertEquals(base, NavDestinationsPolicy.tabs(isAdmin = false))
    }

    @Test fun adminGetsAdminAfterLibrary() {
        assertEquals(base + MainTab.Admin, NavDestinationsPolicy.tabs(isAdmin = true))
    }

    @Test fun librariesNeverHideTabs() {
        assertEquals(base, NavDestinationsPolicy.tabs(false, emptyList()))
        val onlyBooks = listOf(MeLibrary(id = "l1", name = "Books", kind = "book", role = "member"))
        assertEquals(base, NavDestinationsPolicy.tabs(false, onlyBooks))
    }

    @Test fun sermonsFollowsBooksOnlyWithASermonsLibrary() {
        val folders = MeLibrary(id = "l1", name = "Books", kind = "book", role = "listener", bookLayout = "folders")
        val older = MeLibrary(id = "l2", name = "Old", kind = "book", role = "listener") // no bookLayout: older server
        val musicOnly = MeLibrary(id = "l3", name = "Songs", kind = "music", role = "listener", bookLayout = "sermons") // layout alone never makes a music library sermons
        assertEquals(base, NavDestinationsPolicy.tabs(false, listOf(folders, older, musicOnly)))

        // A granted (not owned) sermons library is enough.
        val granted = MeLibrary(id = "l4", name = "Messages", kind = "sermon", role = "listener", owned = false)
        val withSermons = listOf(MainTab.Home, MainTab.Books, MainTab.Sermons, MainTab.Music, MainTab.Podcasts, MainTab.Library)
        assertEquals(withSermons, NavDestinationsPolicy.tabs(false, listOf(folders, granted)))
        assertEquals(withSermons + MainTab.Admin, NavDestinationsPolicy.tabs(true, listOf(granted)))
    }

    @Test fun shellStateDerivesTabs() {
        val granted = MeLibrary(id = "l4", name = "Messages", kind = "sermon", role = "listener")
        assertTrue(MainTab.Sermons in ShellState(libraries = listOf(granted)).tabs)
        // Legacy server (not upgraded yet): book + sermons layout still gets the tab.
        val legacy = MeLibrary(id = "l5", name = "Messages", kind = "book", role = "listener", bookLayout = "sermons")
        assertTrue(MainTab.Sermons in ShellState(libraries = listOf(legacy)).tabs)
        assertFalse(MainTab.Sermons in ShellState().tabs)
        assertFalse(MainTab.Admin in ShellState(isAdmin = false).tabs)
        assertTrue(MainTab.Admin in ShellState(isAdmin = true).tabs)
    }

    @Test fun railFromSixHundredDp() {
        assertFalse(usesRail(com.woodarddigital.soundbucket.core.designsystem.SbWidthClass.of(599)))
        assertTrue(usesRail(com.woodarddigital.soundbucket.core.designsystem.SbWidthClass.of(600)))
    }
}
