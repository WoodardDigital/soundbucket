package com.woodarddigital.soundbucket.shell

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton

/** What a screen shows until the feature worker replaces it. */
const val COMING_IN_A1 = "Coming together in A1"

/** Themed stand-in for a screen that is not built yet: top bar, title and a note. Replace the call, not this. */
@Composable
fun PlaceholderScreen(
    title: String,
    modifier: Modifier = Modifier,
    onBack: (() -> Unit)? = null,
    body: String = COMING_IN_A1,
    extra: @Composable ColumnScope.() -> Unit = {},
) {
    SbScreenScaffold(title, modifier, onBack = onBack) {
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            SbEmptyState(title, body, Modifier.padding(top = 96.dp))
            extra()
        }
    }
}

/** Library, Account and Admin arrive in phase A5. Until then they show this and a way to sign out. */
@Composable
fun LaterPhaseScreen(title: String, onSignOut: () -> Unit, modifier: Modifier = Modifier, onBack: (() -> Unit)? = null) {
    PlaceholderScreen(title, modifier, onBack, body = "Coming in a later phase (A5)") {
        SbSecondaryButton("Sign out", onSignOut, Modifier.padding(horizontal = 32.dp, vertical = 16.dp))
    }
}
