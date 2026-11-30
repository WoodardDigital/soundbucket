package com.woodarddigital.soundbucket.widget

import androidx.compose.ui.graphics.Color
import androidx.glance.color.ColorProvider
import com.woodarddigital.soundbucket.core.designsystem.Palette
import com.woodarddigital.soundbucket.core.designsystem.colors

/**
 * The widget's colours: the app's own tokens. A widget cannot read the in-app theme choice without waking the app, so it follows the
 * system: day is the Classic light palette, night is the Modern (dark) palette.
 */
object WidgetColors {
    private val day = Palette.ClassicLight.colors()
    private val night = Palette.ModernDark.colors()

    private fun pair(light: Color, dark: Color) = ColorProvider(day = light, night = dark)

    val background = pair(day.surface, night.surface)
    val title = pair(day.text, night.text)
    val subtitle = pair(day.muted, night.muted)
    val track = pair(day.border, night.borderStrong)
    val accent = pair(day.accent, night.accent)
    val onAccent = pair(day.onAccent, night.onAccent)
    val icon = pair(day.text, night.text)
}
