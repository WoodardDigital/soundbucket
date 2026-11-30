package com.woodarddigital.soundbucket.core.player.auto

import android.net.Uri

/**
 * Tab and folder icons: vector drawables in this module, addressed by `android.resource://` URIs, which Auto resolves
 * against the app's package. They are monochrome so the head unit can tint them for day and night.
 */
data class AutoIcons(val packageName: String) {
    private fun res(name: String): Uri = Uri.parse("android.resource://$packageName/drawable/$name")
    val continueListening: Uri get() = res("ic_auto_continue")
    val downloads: Uri get() = res("ic_auto_downloads")
    val books: Uri get() = res("ic_auto_books")
    val music: Uri get() = res("ic_auto_music")
    val liked: Uri get() = res("ic_auto_liked")
    val podcasts: Uri get() = res("ic_auto_podcasts")
    val radio: Uri get() = res("ic_auto_radio")
}
