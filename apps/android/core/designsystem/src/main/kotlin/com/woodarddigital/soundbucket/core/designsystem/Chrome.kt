package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * The top bar: optional back arrow, a title, and action slots on the right. Modern draws it on the page colour, Classic
 * on the coloured top bar. It pads for the status bar itself, so the bar reaches under it.
 */
@Composable
fun SbTopBar(
    title: String,
    modifier: Modifier = Modifier,
    onBack: (() -> Unit)? = null,
    actions: @Composable RowScope.() -> Unit = {},
) {
    val c = SbTheme.colors
    Row(
        modifier
            .fillMaxWidth()
            .background(c.topbarBg)
            .windowInsetsPadding(WindowInsets.statusBars)
            .height(56.dp)
            .padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (onBack != null) {
            Box(
                Modifier.size(48.dp).clickable(role = Role.Button, onClick = onBack).semantics { contentDescription = "Back" },
                contentAlignment = Alignment.Center,
            ) { SbIconView(SbIcon.Back, c.topbarText) }
        } else {
            Box(Modifier.size(12.dp))
        }
        Text(
            title,
            modifier = Modifier.weight(1f).semantics { heading() },
            color = c.topbarText,
            style = MaterialTheme.typography.titleLarge,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        actions()
    }
}

/** An icon button for [SbTopBar] actions, 48 dp touch target. */
@Composable
fun SbTopBarAction(icon: SbIcon, description: String, onClick: () -> Unit) {
    Box(
        Modifier.size(48.dp).clickable(role = Role.Button, onClick = onClick).semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) { SbIconView(icon, SbTheme.colors.topbarText) }
}

/**
 * Standard screen: the [SbTopBar] over a content area, with optional pull to refresh. The content scrolls itself
 * (a LazyColumn, or a Column with `verticalScroll`) so the pull gesture can start. Screens inside the main shell
 * leave [onBack] null on a tab root and pass it on detail screens.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SbScreenScaffold(
    title: String,
    modifier: Modifier = Modifier,
    onBack: (() -> Unit)? = null,
    actions: @Composable RowScope.() -> Unit = {},
    onRefresh: (() -> Unit)? = null,
    refreshing: Boolean = false,
    content: @Composable BoxScope.() -> Unit,
) {
    val c = SbTheme.colors
    Column(
        modifier
            .fillMaxSize()
            .background(c.bg)
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal)),
    ) {
        SbTopBar(title, onBack = onBack, actions = actions)
        // The bottom inset is a no-op inside the shell on a phone (the bar consumed it); with a rail it keeps lists clear.
        Box(Modifier.weight(1f).fillMaxWidth().windowInsetsPadding(WindowInsets.navigationBars)) {
            if (onRefresh != null) {
                val state = rememberPullToRefreshState()
                PullToRefreshBox(
                    isRefreshing = refreshing,
                    onRefresh = onRefresh,
                    modifier = Modifier.fillMaxSize(),
                    state = state,
                    indicator = {
                        PullToRefreshDefaults.Indicator(
                            state = state,
                            isRefreshing = refreshing,
                            modifier = Modifier.align(Alignment.TopCenter),
                            containerColor = c.surface2,
                            color = c.accent,
                        )
                    },
                    content = content,
                )
            } else {
                content()
            }
        }
    }
}

/** Nothing to show: a title and a line of explanation, centred. */
@Composable
fun SbEmptyState(title: String, body: String? = null, modifier: Modifier = Modifier, action: (@Composable () -> Unit)? = null) {
    val c = SbTheme.colors
    Column(
        modifier.fillMaxWidth().padding(32.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterVertically),
    ) {
        Text(title, color = c.text, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
        if (body != null) Text(body, color = c.muted, style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center)
        if (action != null) Box(Modifier.padding(top = 8.dp)) { action() }
    }
}

/** A load failed: the message the user should see and a retry. */
@Composable
fun SbErrorState(message: String, onRetry: () -> Unit, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    Column(
        modifier.fillMaxWidth().padding(32.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
    ) {
        SbIconView(SbIcon.Alert, c.danger, size = 32.dp)
        Text(message, color = c.text2, style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center)
        SbSecondaryButton("Try again", onRetry, Modifier.widthIn(max = 220.dp))
    }
}

/** A centred spinner. */
@Composable
fun SbLoading(modifier: Modifier = Modifier) {
    Box(modifier.fillMaxWidth().heightIn(min = 120.dp), contentAlignment = Alignment.Center) {
        CircularProgressIndicator(color = SbTheme.colors.accent, strokeWidth = 3.dp)
    }
}

enum class SbBannerKind { Info, Offline, Error }

/** A full-width notice under the top bar: offline, or an error that does not block the screen. */
@Composable
fun SbBanner(text: String, modifier: Modifier = Modifier, kind: SbBannerKind = SbBannerKind.Info) {
    val c = SbTheme.colors
    val (bg, fg, icon) = when (kind) {
        SbBannerKind.Error -> Triple(c.dangerBg, c.dangerText, SbIcon.Alert)
        SbBannerKind.Offline -> Triple(c.chip, c.text2, SbIcon.Wifi)
        SbBannerKind.Info -> Triple(c.surface2, c.text2, SbIcon.Alert)
    }
    Row(
        modifier.fillMaxWidth().background(bg).padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        SbIconView(icon, fg, size = 18.dp)
        Text(text, color = fg, fontSize = 13.sp, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
    }
}
