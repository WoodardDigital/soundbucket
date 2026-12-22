package com.woodarddigital.soundbucket.shares

import android.content.Context
import android.content.ClipData
import android.content.Intent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.toClipEntry
import kotlinx.coroutines.launch

/**
 * The system share sheet's intent for a link: plain text, the [url] as the text and [title] as the subject. The app
 * never registers for `/s/` links, so a received one always opens in the browser.
 */
fun shareLinkIntent(url: String, title: String): Intent =
    Intent(Intent.ACTION_SEND)
        .setType("text/plain")
        .putExtra(Intent.EXTRA_TEXT, url)
        .putExtra(Intent.EXTRA_SUBJECT, title)

/** Opens the chooser for [shareLinkIntent]. */
fun Context.startShareChooser(url: String, title: String) {
    startActivity(Intent.createChooser(shareLinkIntent(url, title), null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}

/** Copies a share link. A public link is not a secret, so unlike one-time codes it is not marked sensitive. */
@Composable
fun rememberCopyLink(): (String) -> Unit {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    return { url -> scope.launch { clipboard.setClipEntry(ClipData.newPlainText("SoundBucket clip link", url).toClipEntry()) } }
}
