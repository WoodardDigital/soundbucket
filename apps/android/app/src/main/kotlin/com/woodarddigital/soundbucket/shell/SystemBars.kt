package com.woodarddigital.soundbucket.shell

import android.graphics.Color
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.LocalActivity
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect

/**
 * Keeps the status and navigation bar icons readable on the current screen: light icons on a dark bar, dark icons on a
 * light one. The window is already edge to edge (`MainActivity`); this only picks the icon colours.
 */
@Composable
fun SystemBarsEffect(darkStatusBar: Boolean, darkNavigationBar: Boolean) {
    val activity = LocalActivity.current as? ComponentActivity ?: return
    SideEffect {
        activity.enableEdgeToEdge(
            statusBarStyle = barStyle(darkStatusBar),
            navigationBarStyle = barStyle(darkNavigationBar),
        )
    }
}

// dark() draws light icons for a dark bar; light() draws dark icons for a light bar. Both are transparent.
private fun barStyle(dark: Boolean) =
    if (dark) SystemBarStyle.dark(Color.TRANSPARENT) else SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
