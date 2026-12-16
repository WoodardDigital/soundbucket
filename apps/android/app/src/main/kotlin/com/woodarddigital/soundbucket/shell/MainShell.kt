package com.woodarddigital.soundbucket.shell

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.NavigationRailItemDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import com.woodarddigital.soundbucket.admin.adminDestination
import com.woodarddigital.soundbucket.books.booksDestination
import com.woodarddigital.soundbucket.sermons.sermonsDestination
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.SbWidthClass
import com.woodarddigital.soundbucket.home.homeDestination
import com.woodarddigital.soundbucket.library.libraryDestination
import com.woodarddigital.soundbucket.music.musicDestination
import com.woodarddigital.soundbucket.nav.Home
import com.woodarddigital.soundbucket.podcasts.podcastsDestination
import com.woodarddigital.soundbucket.search.searchDestination

/** Test tags on the shell chrome, for UI tests. */
object ShellTags {
    const val BottomBar = "shell_bottom_bar"
    const val Rail = "shell_rail"
    fun tab(tab: MainTab) = "shell_tab_${tab.name}"
}

/** The shell wants a rail from 600 dp up (tablets, foldables, landscape phones are still bars below that). */
fun usesRail(widthClass: SbWidthClass): Boolean = widthClass != SbWidthClass.Compact

/**
 * The signed-in app: tabs, a back stack per tab, the offline banner and the feature screens from [graph]. Stateless:
 * the host ([ShellHost]) supplies the tabs, the width class and the offline flag, so tests need no Hilt.
 */
@Composable
fun MainShell(
    tabs: List<MainTab>,
    widthClass: SbWidthClass,
    offline: Boolean,
    navController: NavHostController,
    modifier: Modifier = Modifier,
    dock: @Composable () -> Unit = {},
    player: @Composable BoxScope.() -> Unit = {},
    overlay: @Composable BoxScope.() -> Unit = {},
    onTabTap: () -> Unit = {},
    graph: NavGraphBuilder.() -> Unit,
) {
    Box(modifier.fillMaxSize()) {
        ShellChrome(
            tabs = tabs,
            selected = navController.currentTab(),
            widthClass = widthClass,
            offline = offline,
            onTab = { onTabTap(); navController.switchTab(it) },
            dock = dock,
            player = player,
        ) {
            NavHost(navController, startDestination = Home, builder = graph)
        }
        overlay()
    }
}

/** Every destination of the signed-in app. Feature workers add routes in their own `<Feature>Nav.kt`, not here. */
fun NavGraphBuilder.mainGraph(nav: NavHostController, onSignOut: () -> Unit) {
    homeDestination(nav)
    booksDestination(nav)
    sermonsDestination(nav)
    musicDestination(nav)
    podcastsDestination(nav)
    searchDestination(nav)
    libraryDestination(nav, onSignOut)
    adminDestination(nav, onSignOut)
}

/**
 * Bottom bar on phones (width under 600 dp), navigation rail from 600 dp, offline banner on top, [content] in the
 * middle. Edge to edge: the bars pad for the system bars themselves and the content area consumes what they covered,
 * so screens (see `SbScreenScaffold`) never pad twice. [player] (the full player) covers the content and the dock but
 * not the bar or rail, so the tabs stay usable while it is open.
 */
@Composable
fun ShellChrome(
    tabs: List<MainTab>,
    selected: MainTab?,
    widthClass: SbWidthClass,
    offline: Boolean,
    onTab: (MainTab) -> Unit,
    modifier: Modifier = Modifier,
    dock: @Composable () -> Unit = {},
    player: @Composable BoxScope.() -> Unit = {},
    content: @Composable () -> Unit,
) {
    val c = SbTheme.colors
    val rail = usesRail(widthClass)
    Row(modifier.fillMaxSize().background(c.bg)) {
        if (rail) ShellRail(tabs, selected, onTab)
        Column(Modifier.weight(1f).fillMaxHeight()) {
            if (offline) {
                Box(Modifier.fillMaxWidth().background(c.chip).windowInsetsPadding(WindowInsets.statusBars)) { OfflineBanner(offlineText(selected)) }
            }
            var inner = Modifier.weight(1f).fillMaxWidth()
            if (offline) inner = inner.consumeWindowInsets(WindowInsets.statusBars)
            inner = if (rail) {
                inner.consumeWindowInsets(WindowInsets.safeDrawing.only(WindowInsetsSides.Start))
            } else {
                inner.consumeWindowInsets(WindowInsets.navigationBars)
            }
            Box(inner) {
                Column(Modifier.fillMaxSize()) {
                    Box(Modifier.weight(1f).fillMaxWidth()) { content() }
                    // The mini player sits above the navigation bar on every screen.
                    dock()
                }
                player()
            }
            if (!rail) ShellBottomBar(tabs, selected, onTab)
        }
    }
}

@Composable
private fun ShellBottomBar(tabs: List<MainTab>, selected: MainTab?, onTab: (MainTab) -> Unit) {
    val c = SbTheme.colors
    Column(Modifier.testTag(ShellTags.BottomBar)) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(c.border))
        NavigationBar(containerColor = c.navBg, contentColor = c.muted, tonalElevation = 0.dp) {
            tabs.forEach { tab ->
                val on = tab == selected
                NavigationBarItem(
                    selected = on,
                    onClick = { onTab(tab) },
                    modifier = Modifier.testTag(ShellTags.tab(tab)),
                    icon = { SbIconView(tab.icon, if (on) c.navActiveText else c.muted) },
                    label = { Text(tab.label, fontSize = 11.sp, maxLines = 1) },
                    alwaysShowLabel = true,
                    colors = NavigationBarItemDefaults.colors(
                        selectedTextColor = c.navActiveText,
                        unselectedTextColor = c.muted,
                        indicatorColor = c.navActiveBg,
                    ),
                )
            }
        }
    }
}

@Composable
private fun ShellRail(tabs: List<MainTab>, selected: MainTab?, onTab: (MainTab) -> Unit) {
    val c = SbTheme.colors
    Row(Modifier.fillMaxHeight().testTag(ShellTags.Rail).background(c.navBg)) {
        NavigationRail(containerColor = c.navBg, contentColor = c.muted) {
            Column(
                Modifier.fillMaxHeight(),
                verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.Top),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                tabs.forEach { tab ->
                    val on = tab == selected
                    NavigationRailItem(
                        selected = on,
                        onClick = { onTab(tab) },
                        modifier = Modifier.testTag(ShellTags.tab(tab)),
                        icon = { SbIconView(tab.icon, if (on) c.navActiveText else c.muted) },
                        label = { Text(tab.label, fontSize = 11.sp, maxLines = 1) },
                        alwaysShowLabel = true,
                        colors = NavigationRailItemDefaults.colors(
                            selectedTextColor = c.navActiveText,
                            unselectedTextColor = c.muted,
                            indicatorColor = c.navActiveBg,
                        ),
                    )
                }
            }
        }
        Box(Modifier.fillMaxHeight().width(1.dp).background(c.border))
    }
}
