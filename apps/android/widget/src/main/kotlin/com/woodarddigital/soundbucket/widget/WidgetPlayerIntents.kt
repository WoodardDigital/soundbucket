package com.woodarddigital.soundbucket.widget

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.view.KeyEvent
import com.woodarddigital.soundbucket.core.player.PlaybackService

/**
 * Intents that drive the player service with a media button, the way a headset does. Media3's service turns an
 * `ACTION_MEDIA_BUTTON` into a player command (and, with nothing loaded, resumes the last item). Each carries its own `data`
 * so the PendingIntents Glance makes for the different buttons never collapse into one.
 */
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
object WidgetPlayerIntents {
    fun mediaKey(context: Context, keyCode: Int): Intent =
        Intent(Intent.ACTION_MEDIA_BUTTON)
            .setComponent(ComponentName(context, PlaybackService::class.java))
            .setData(Uri.parse("soundbucket-widget://key/$keyCode"))
            .putExtra(Intent.EXTRA_KEY_EVENT, KeyEvent(KeyEvent.ACTION_DOWN, keyCode))

    fun openApp(context: Context): Intent =
        (context.packageManager.getLaunchIntentForPackage(context.packageName) ?: Intent())
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
}
