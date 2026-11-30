package com.woodarddigital.soundbucket.home

import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember

/** A snackbar host a screen shows its own messages in (the book screen's "Bookmark deleted" with Undo). */
class ScreenSnackbar(val host: SnackbarHostState)

@Composable
fun rememberScreenSnackbar(): ScreenSnackbar {
    val host = remember { SnackbarHostState() }
    return remember(host) { ScreenSnackbar(host) }
}
