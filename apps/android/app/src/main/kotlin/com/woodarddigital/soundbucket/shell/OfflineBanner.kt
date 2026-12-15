package com.woodarddigital.soundbucket.shell

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind

/** Offline, anything not downloaded cannot play, so each section lists only downloads (as the web's banner says). */
const val OFFLINE_TEXT = "You're offline. Showing what's saved on this phone."

fun offlineText(tab: MainTab?): String = when (tab) {
    MainTab.Books -> "Offline. Showing downloaded books."
    MainTab.Sermons -> "Offline. Showing downloaded sermons."
    MainTab.Music -> "Offline. Showing downloaded music."
    MainTab.Podcasts -> "Offline. Showing downloaded episodes."
    else -> OFFLINE_TEXT
}

/** The strip under the top of the content while the device is offline. */
@Composable
fun OfflineBanner(text: String = OFFLINE_TEXT, modifier: Modifier = Modifier) {
    SbBanner(text, modifier, SbBannerKind.Offline)
}
