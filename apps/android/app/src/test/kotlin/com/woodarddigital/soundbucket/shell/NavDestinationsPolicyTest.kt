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

    @Test fun shellStateDerivesTabs() {
        assertFalse(MainTab.Admin in ShellState(isAdmin = false).tabs)
        assertTrue(MainTab.Admin in ShellState(isAdmin = true).tabs)
    }

    @Test fun railFromSixHundredDp() {
        assertFalse(usesRail(com.woodarddigital.soundbucket.core.designsystem.SbWidthClass.of(599)))
        assertTrue(usesRail(com.woodarddigital.soundbucket.core.designsystem.SbWidthClass.of(600)))
    }
}
