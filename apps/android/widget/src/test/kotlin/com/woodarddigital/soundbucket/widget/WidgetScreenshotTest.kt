package com.woodarddigital.soundbucket.widget

import android.app.Application
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.glance.ExperimentalGlanceApi
import androidx.glance.action.Action
import androidx.glance.appwidget.ExperimentalGlanceRemoteViewsApi
import androidx.glance.appwidget.GlanceRemoteViews
import androidx.test.core.app.ApplicationProvider
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import kotlinx.coroutines.runBlocking
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Draws the widget to PNGs with Glance's `GlanceRemoteViews` (the real RemoteViews the launcher would get), inflated in
 * Robolectric. `verifyRoborazziDebug` compares them with `src/test/screenshots`. Day and night come from the system
 * `night` qualifier, which is how the widget picks its palette.
 */
@OptIn(ExperimentalGlanceApi::class, ExperimentalGlanceRemoteViewsApi::class)
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34])
class WidgetScreenshotTest {
    private val noop = object : Action {}
    private val actions = WidgetActions(noop, noop, noop, noop)

    private val playingBook = WidgetContent(
        idle = false, empty = false, title = "Project Hail Mary", subtitle = "Andy Weir", coverId = "b1", coverHash = "h",
        progress = 0.42f, playing = true, kind = com.woodarddigital.soundbucket.core.player.PlayKind.Book,
    )
    private val pausedSong = playingBook.copy(title = "Everything In Its Right Place", subtitle = "Radiohead", progress = 0.7f, playing = false, kind = com.woodarddigital.soundbucket.core.player.PlayKind.Track)
    private val idle = playingBook.copy(idle = true, playing = false, progress = 0.15f, title = "The Long Way to a Small, Angry Planet")
    private val empty = WidgetContent.idle(null)

    private fun cover(): Bitmap {
        val b = Bitmap.createBitmap(128, 128, Bitmap.Config.ARGB_8888)
        Paint().also { it.shader = LinearGradient(0f, 0f, 128f, 128f, Color.parseColor("#C2562B"), Color.parseColor("#3B3F8F"), Shader.TileMode.CLAMP) }
            .let { Canvas(b).drawRect(0f, 0f, 128f, 128f, it) }
        return b
    }

    private fun shoot(name: String, night: Boolean, size: WidgetSize, content: WidgetContent, withCover: Boolean = true) {
        RuntimeEnvironment.setQualifiers("w360dp-h640dp-" + (if (night) "night" else "notnight") + "-xxhdpi")
        val context = ApplicationProvider.getApplicationContext<Application>()
        val (w, h) = if (size == WidgetSize.Wide4x1) 320 to 72 else 320 to 140
        val bitmap = if (withCover) cover() else null
        val views = runBlocking {
            GlanceRemoteViews().compose(context, DpSize(w.dp, h.dp)) { SbWidgetBody(size, content, bitmap, actions) }.remoteViews
        }
        val density = context.resources.displayMetrics.density
        val host = FrameLayout(context)
        val view = views.apply(context, host)
        host.addView(view, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        val wp = (w * density).toInt()
        val hp = (h * density).toInt()
        host.measure(View.MeasureSpec.makeMeasureSpec(wp, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(hp, View.MeasureSpec.EXACTLY))
        host.layout(0, 0, wp, hp)
        host.setBackgroundColor(if (night) Color.parseColor("#101114") else Color.parseColor("#F1F3F4"))
        val shot = Bitmap.createBitmap(wp, hp, Bitmap.Config.ARGB_8888)
        host.draw(Canvas(shot))
        shot.captureRoboImage("src/test/screenshots/$name.png", Options)
    }

    @Test fun wide() {
        for (night in listOf(false, true)) {
            val t = if (night) "dark" else "light"
            shoot("widget_4x1_playing_$t", night, WidgetSize.Wide4x1, playingBook)
            shoot("widget_4x1_paused_song_$t", night, WidgetSize.Wide4x1, pausedSong)
            shoot("widget_4x1_idle_$t", night, WidgetSize.Wide4x1, idle)
            shoot("widget_4x1_empty_$t", night, WidgetSize.Wide4x1, empty, withCover = false)
        }
    }

    @Test fun tall() {
        for (night in listOf(false, true)) {
            val t = if (night) "dark" else "light"
            shoot("widget_4x2_playing_$t", night, WidgetSize.Tall4x2, playingBook)
            shoot("widget_4x2_paused_song_$t", night, WidgetSize.Tall4x2, pausedSong)
            shoot("widget_4x2_idle_$t", night, WidgetSize.Tall4x2, idle)
            shoot("widget_4x2_empty_$t", night, WidgetSize.Tall4x2, empty, withCover = false)
        }
    }

    private companion object {
        val Options = RoborazziOptions(compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.005f))
    }
}
