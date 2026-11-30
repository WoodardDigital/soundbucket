package com.woodarddigital.soundbucket.shell

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.test.performClick
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.toRoute
import com.woodarddigital.soundbucket.core.designsystem.SbWidthClass
import com.woodarddigital.soundbucket.nav.BookDetail
import com.woodarddigital.soundbucket.nav.Books
import com.woodarddigital.soundbucket.nav.Home
import com.woodarddigital.soundbucket.nav.Music
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Assert.assertEquals
import org.junit.Test

/** The real NavHost with stand-in screens (no Hilt): tab switching keeps each tab's own back stack. */
class ShellNavigationTest : ScreenshotTest() {
    private lateinit var nav: NavHostController

    private var playerOpen by mutableStateOf(false)

    private fun showShell(admin: Boolean = false) {
        screenshots.show(ScreenshotTheme.Modern) {
            nav = rememberNavController()
            MainShell(
                NavDestinationsPolicy.tabs(admin), SbWidthClass.Compact, offline = false, navController = nav,
                player = { if (playerOpen) Box(Modifier.fillMaxSize().background(Color.Black)) { Text("Full player") } },
                onTabTap = { playerOpen = false },
            ) {
                composable<Home> { PlaceholderScreen("Home", body = "Home page") }
                composable<Books> { PlaceholderScreen("Books", body = "Books page") }
                composable<BookDetail> { PlaceholderScreen("Detail", body = "Book ${it.toRoute<BookDetail>().id}") }
                composable<Music> { PlaceholderScreen("Music", body = "Music page") }
            }
        }
        screenshots.settle()
    }

    private fun openPlayer() {
        screenshots.compose.runOnUiThread {
            playerOpen = true
            Snapshot.sendApplyNotifications()
        }
        screenshots.settle()
    }

    private fun tap(tab: MainTab) {
        screenshots.compose.onNodeWithTag(ShellTags.tab(tab)).performClick()
        // A paused test clock does not flush plain state writes from a click; the app's real clock does.
        screenshots.compose.runOnUiThread { Snapshot.sendApplyNotifications() }
        screenshots.settle()
    }

    @Test fun startsOnHome() {
        showShell()
        screenshots.compose.onNodeWithText("Home page").assertExists()
        screenshots.compose.onNodeWithTag(ShellTags.tab(MainTab.Home)).assertIsSelected()
    }

    @Test fun eachTabKeepsItsOwnBackStack() {
        showShell()
        tap(MainTab.Books)
        screenshots.compose.onNodeWithText("Books page").assertExists()
        screenshots.compose.runOnUiThread { nav.navigate(BookDetail("b1")) }
        screenshots.settle()
        screenshots.compose.onNodeWithText("Book b1").assertExists()
        screenshots.compose.onNodeWithTag(ShellTags.tab(MainTab.Books)).assertIsSelected() // detail keeps its tab lit
        tap(MainTab.Music)
        screenshots.compose.onNodeWithText("Music page").assertExists()
        tap(MainTab.Books)
        screenshots.compose.onNodeWithText("Book b1").assertExists() // restored, not reset
        tap(MainTab.Books) // tapping the current tab goes to its root
        screenshots.compose.onNodeWithText("Books page").assertExists()
    }

    @Test fun adminTabOnlyForAdmins() {
        showShell(admin = false)
        screenshots.compose.onNodeWithTag(ShellTags.tab(MainTab.Admin)).assertDoesNotExist()
    }

    @Test fun backFromDetailReturnsToTabRoot() {
        showShell()
        tap(MainTab.Books)
        screenshots.compose.runOnUiThread { nav.navigate(BookDetail("b2")) }
        screenshots.settle()
        screenshots.compose.runOnUiThread { assertEquals(true, nav.popBackStack()) }
        screenshots.settle()
        screenshots.compose.onNodeWithText("Books page").assertExists()
    }

    @Test fun tabClosesThePlayerAndGoesToItsPane() {
        showShell()
        tap(MainTab.Music)
        openPlayer()
        screenshots.compose.onNodeWithText("Full player").assertExists()
        screenshots.compose.onNodeWithTag(ShellTags.BottomBar).assertExists() // the bar stays visible over the player
        tap(MainTab.Home)
        screenshots.compose.onNodeWithText("Full player").assertDoesNotExist()
        screenshots.compose.onNodeWithText("Home page").assertExists()
    }

    @Test fun currentTabAlsoClosesThePlayer() {
        showShell()
        openPlayer()
        screenshots.compose.onNodeWithText("Full player").assertExists()
        tap(MainTab.Home)
        screenshots.compose.onNodeWithText("Full player").assertDoesNotExist()
        screenshots.compose.onNodeWithText("Home page").assertExists()
    }
}
