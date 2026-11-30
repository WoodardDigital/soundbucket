package com.woodarddigital.soundbucket.widget

import android.content.Context
import android.graphics.Bitmap
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.dp
import androidx.glance.ColorFilter
import androidx.glance.GlanceModifier
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.action.Action
import androidx.glance.action.clickable
import androidx.glance.appwidget.LinearProgressIndicator
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.action.actionStartService
import androidx.glance.appwidget.cornerRadius
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.ContentScale
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxHeight
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle

/** The two sizes the picker offers. */
enum class WidgetSize { Wide4x1, Tall4x2 }

/** The widget's actions as Glance [Action]s; tests pass plain ones. */
class WidgetActions(val open: Action, val playPause: Action, val skip: Action, val back: Action)

fun widgetActions(context: Context, content: WidgetContent): WidgetActions = WidgetActions(
    open = actionStartActivity(WidgetPlayerIntents.openApp(context)),
    playPause = actionStartService(WidgetPlayerIntents.mediaKey(context, WidgetKeys.playPause()), isForegroundService = true),
    skip = actionStartService(WidgetPlayerIntents.mediaKey(context, WidgetKeys.skip(content)), isForegroundService = true),
    back = actionStartService(WidgetPlayerIntents.mediaKey(context, WidgetKeys.back(content)), isForegroundService = true),
)

/** The widget body. [cover] is null while there is no art (offline and never cached): a plain tile stands in. */
@Composable
fun SbWidgetBody(size: WidgetSize, content: WidgetContent, cover: Bitmap?, actions: WidgetActions) {
    Box(
        modifier = GlanceModifier.fillMaxSize().background(WidgetColors.background).cornerRadius(20.dp).clickable(actions.open),
    ) {
        when (size) {
            WidgetSize.Wide4x1 -> Wide(content, cover, actions)
            WidgetSize.Tall4x2 -> Tall(content, cover, actions)
        }
    }
}

@Composable
private fun Wide(c: WidgetContent, cover: Bitmap?, a: WidgetActions) {
    Row(modifier = GlanceModifier.fillMaxSize().padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Cover(cover, GlanceModifier.size(56.dp))
        Spacer(GlanceModifier.width(10.dp))
        Column(modifier = GlanceModifier.defaultWeight(), verticalAlignment = Alignment.CenterVertically) {
            Text(c.title, maxLines = 1, style = TextStyle(color = WidgetColors.title, fontSize = 14.sp(), fontWeight = FontWeight.Bold))
            if (c.subtitle.isNotEmpty()) Text(c.subtitle, maxLines = 1, style = TextStyle(color = WidgetColors.subtitle, fontSize = 12.sp()))
            if (!c.empty) {
                Spacer(GlanceModifier.height(6.dp))
                Progress(c.progress)
            }
        }
        if (!c.empty) {
            Spacer(GlanceModifier.width(6.dp))
            PlayButton(c, a, 40.dp)
            Spacer(GlanceModifier.width(4.dp))
            IconButton(skipIcon(c), "Skip", a.skip, 36.dp)
        }
    }
}

@Composable
private fun Tall(c: WidgetContent, cover: Bitmap?, a: WidgetActions) {
    Row(modifier = GlanceModifier.fillMaxSize().padding(10.dp), verticalAlignment = Alignment.CenterVertically) {
        Cover(cover, GlanceModifier.size(88.dp))
        Spacer(GlanceModifier.width(12.dp))
        Column(modifier = GlanceModifier.defaultWeight().fillMaxHeight(), verticalAlignment = Alignment.CenterVertically) {
            if (c.idle && !c.empty) Text(WidgetContent.IDLE_LABEL, maxLines = 1, style = TextStyle(color = WidgetColors.accent, fontSize = 11.sp(), fontWeight = FontWeight.Medium))
            Text(c.title, maxLines = 1, style = TextStyle(color = WidgetColors.title, fontSize = 16.sp(), fontWeight = FontWeight.Bold))
            if (c.subtitle.isNotEmpty()) Text(c.subtitle, maxLines = 1, style = TextStyle(color = WidgetColors.subtitle, fontSize = 13.sp()))
            if (!c.empty) {
                Spacer(GlanceModifier.height(6.dp))
                Progress(c.progress)
                Spacer(GlanceModifier.height(4.dp))
                Row(modifier = GlanceModifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalAlignment = Alignment.CenterHorizontally) {
                    IconButton(backIcon(c), "Back", a.back, 36.dp)
                    Spacer(GlanceModifier.width(12.dp))
                    PlayButton(c, a, 40.dp)
                    Spacer(GlanceModifier.width(12.dp))
                    IconButton(skipIcon(c), "Skip", a.skip, 36.dp)
                }
            }
        }
    }
}

@Composable
private fun Cover(cover: Bitmap?, modifier: GlanceModifier) {
    if (cover != null) {
        Image(ImageProvider(cover), contentDescription = "Cover", modifier = modifier.cornerRadius(10.dp), contentScale = ContentScale.Crop)
    } else {
        Box(modifier = modifier.background(WidgetColors.track).cornerRadius(10.dp), contentAlignment = Alignment.Center) {
            Image(ImageProvider(R.drawable.ic_widget_music), contentDescription = null, modifier = GlanceModifier.size(24.dp), colorFilter = ColorFilter.tint(WidgetColors.subtitle))
        }
    }
}

@Composable
private fun Progress(fraction: Float) {
    LinearProgressIndicator(
        progress = fraction.coerceIn(0f, 1f),
        modifier = GlanceModifier.fillMaxWidth().height(4.dp),
        color = WidgetColors.accent,
        backgroundColor = WidgetColors.track,
    )
}

@Composable
private fun PlayButton(c: WidgetContent, a: WidgetActions, size: androidx.compose.ui.unit.Dp) {
    Box(
        modifier = GlanceModifier.size(size).background(WidgetColors.accent).cornerRadius(size / 2).clickable(a.playPause),
        contentAlignment = Alignment.Center,
    ) {
        Image(
            ImageProvider(if (c.playing) R.drawable.ic_widget_pause else R.drawable.ic_widget_play),
            contentDescription = if (c.playing) "Pause" else "Play",
            modifier = GlanceModifier.size(size / 2),
            colorFilter = ColorFilter.tint(WidgetColors.onAccent),
        )
    }
}

@Composable
private fun IconButton(icon: Int, description: String, action: Action, size: androidx.compose.ui.unit.Dp) {
    Box(modifier = GlanceModifier.size(size).clickable(action), contentAlignment = Alignment.Center) {
        Image(ImageProvider(icon), contentDescription = description, modifier = GlanceModifier.size(size * 0.6f), colorFilter = ColorFilter.tint(WidgetColors.icon))
    }
}

private fun skipIcon(c: WidgetContent) = if (c.skipsTracks) R.drawable.ic_widget_skip_next else R.drawable.ic_widget_forward
private fun backIcon(c: WidgetContent) = if (c.skipsTracks) R.drawable.ic_widget_skip_previous else R.drawable.ic_widget_replay

private fun Int.sp() = androidx.compose.ui.unit.TextUnit(this.toFloat(), androidx.compose.ui.unit.TextUnitType.Sp)
