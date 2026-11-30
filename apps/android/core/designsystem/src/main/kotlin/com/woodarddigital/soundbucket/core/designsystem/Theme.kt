package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.unit.dp

private val LocalSbColors = staticCompositionLocalOf { ModernColors }
private val LocalSbShape = staticCompositionLocalOf { Palette.ModernDark.shape() }
private val LocalThemeName = staticCompositionLocalOf { ThemeName.Modern }

/** Access to the tokens that Material 3 has no slot for. `SbTheme.colors.muted`, `SbTheme.shape.cardRadiusDp`. */
object SbTheme {
    val colors: SbColors
        @Composable @ReadOnlyComposable get() = LocalSbColors.current
    val shape: SbShape
        @Composable @ReadOnlyComposable get() = LocalSbShape.current
    val theme: ThemeName
        @Composable @ReadOnlyComposable get() = LocalThemeName.current
}

internal fun SbColors.toMaterial(): ColorScheme = if (isDark) {
    darkColorScheme(
        primary = accent, onPrimary = onAccent,
        primaryContainer = chip, onPrimaryContainer = text,
        secondary = accent, onSecondary = onAccent,
        background = bg, onBackground = text,
        surface = surface, onSurface = text,
        surfaceVariant = surface2, onSurfaceVariant = muted,
        surfaceContainer = surface, surfaceContainerHigh = surface2, surfaceContainerHighest = chip,
        outline = borderStrong, outlineVariant = border,
        error = danger, onError = text, errorContainer = dangerBg, onErrorContainer = dangerText,
        scrim = scrim,
    )
} else {
    lightColorScheme(
        primary = accent, onPrimary = onAccent,
        primaryContainer = chip, onPrimaryContainer = text,
        secondary = accent, onSecondary = onAccent,
        background = bg, onBackground = text,
        surface = surface, onSurface = text,
        surfaceVariant = surface2, onSurfaceVariant = muted,
        surfaceContainer = surface, surfaceContainerHigh = surface2, surfaceContainerHighest = chip,
        outline = borderStrong, outlineVariant = border,
        error = danger, onError = text, errorContainer = dangerBg, onErrorContainer = dangerText,
        scrim = scrim,
    )
}

/**
 * Wraps content in the chosen look. [choice] is the account's preference, or the last stored one while signed out.
 * `System` follows the device and updates live, as the web does with `prefers-color-scheme`.
 */
@Composable
fun SoundBucketTheme(
    choice: ThemeChoice = ThemeChoice(),
    systemDark: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    val palette = choice.palette(systemDark)
    val colors = palette.colors()
    val shape = palette.shape()
    val r = shape.cardRadiusDp.coerceAtLeast(2).dp
    CompositionLocalProvider(
        LocalSbColors provides colors,
        LocalSbShape provides shape,
        LocalThemeName provides choice.theme,
    ) {
        MaterialTheme(
            colorScheme = colors.toMaterial(),
            typography = sbTypography(choice.theme),
            shapes = Shapes(extraSmall = androidx.compose.foundation.shape.RoundedCornerShape(r)),
            content = content,
        )
    }
}
