package com.woodarddigital.soundbucket.screenshot

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.woodarddigital.soundbucket.core.designsystem.SbWidthClass
import com.woodarddigital.soundbucket.shell.MainTab
import com.woodarddigital.soundbucket.shell.NavDestinationsPolicy
import com.woodarddigital.soundbucket.shell.PlaceholderScreen
import com.woodarddigital.soundbucket.shell.ShellChrome
import com.woodarddigital.soundbucket.shell.ShellTags
import org.junit.Test

/** The shell's chrome around a placeholder screen: phone bottom bar, tablet rail, offline banner, admin tab. */
class ShellScreenshotTest : ScreenshotTest() {
    private val member = NavDestinationsPolicy.tabs(isAdmin = false)
    private val admin = NavDestinationsPolicy.tabs(isAdmin = true)

    @Test fun phoneBottomBar() {
        screenshots.assertScreen("shell_phone") {
            ShellChrome(member, MainTab.Books, SbWidthClass.Compact, offline = false, onTab = {}) { PlaceholderScreen("Books") }
        }
        screenshots.compose.onNodeWithTag(ShellTags.BottomBar).assertIsDisplayed()
        screenshots.compose.onNodeWithTag(ShellTags.Rail).assertDoesNotExist()
        screenshots.compose.onNodeWithTag(ShellTags.tab(MainTab.Books)).assertIsSelected()
    }

    @Test fun phoneAdminOffline() {
        screenshots.assertScreen("shell_phone_admin_offline", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight)) {
            ShellChrome(admin, MainTab.Home, SbWidthClass.Compact, offline = true, onTab = {}) { PlaceholderScreen("Home") }
        }
        screenshots.compose.onNodeWithText("You're offline. Showing what's saved on this phone.").assertIsDisplayed()
        screenshots.compose.onNodeWithTag(ShellTags.tab(MainTab.Admin)).assertIsDisplayed()
    }

    @Test fun tabletRail() {
        screenshots.assertScreen(
            "shell",
            themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight),
            size = ScreenSize.Tablet,
        ) {
            ShellChrome(admin, MainTab.Music, SbWidthClass.Medium, offline = false, onTab = {}) { PlaceholderScreen("Music") }
        }
        screenshots.compose.onNodeWithTag(ShellTags.Rail).assertIsDisplayed()
        screenshots.compose.onNodeWithTag(ShellTags.BottomBar).assertDoesNotExist()
    }
}
