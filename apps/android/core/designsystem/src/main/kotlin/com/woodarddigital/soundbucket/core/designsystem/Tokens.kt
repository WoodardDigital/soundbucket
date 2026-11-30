package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color

/** The two looks. Values match the account preference `theme` (docs/THEMES-SPEC.md section 1). */
enum class ThemeName(val id: String) {
    Modern("modern"),
    Classic("classic");

    companion object {
        /** `spotify` and `gmusic` are the ids saved before the rename; they still load. */
        fun fromId(id: String?): ThemeName = when (id) {
            "spotify" -> Modern
            "gmusic" -> Classic
            else -> entries.firstOrNull { it.id == id } ?: Modern
        }
    }
}

/** The Classic theme's scheme choice. Matches `classicScheme`. Modern has no light variant. */
enum class SchemeChoice(val id: String) {
    Light("light"),
    Dark("dark"),
    System("system");

    companion object {
        fun fromId(id: String?): SchemeChoice = entries.firstOrNull { it.id == id } ?: System
    }
}

@Immutable
data class ThemeChoice(val theme: ThemeName = ThemeName.Modern, val scheme: SchemeChoice = SchemeChoice.System) {
    /** Which palette is on screen, given whether the device is in dark mode. */
    fun palette(systemDark: Boolean): Palette = when (theme) {
        ThemeName.Modern -> Palette.ModernDark
        ThemeName.Classic -> when (scheme) {
            SchemeChoice.Light -> Palette.ClassicLight
            SchemeChoice.Dark -> Palette.ClassicDark
            SchemeChoice.System -> if (systemDark) Palette.ClassicDark else Palette.ClassicLight
        }
    }
}

enum class Palette { ModernDark, ClassicLight, ClassicDark }

/** Colour tokens. Names follow the CSS variables in `apps/web/src/app.css`. */
@Immutable
data class SbColors(
    val isDark: Boolean,
    val bg: Color,
    val surface: Color,
    val surface2: Color,
    val chip: Color,
    val border: Color,
    val borderStrong: Color,
    val text: Color,
    val text2: Color,
    val muted: Color,
    val dim: Color,
    val accent: Color,
    /** Accent used for text and icons (darker than [accent] in Classic light, for contrast). */
    val accentText: Color,
    val onAccent: Color,
    val danger: Color,
    val dangerBg: Color,
    val dangerBorder: Color,
    val dangerText: Color,
    val ok: Color,
    val okBg: Color,
    val warn: Color,
    val topbarBg: Color,
    val topbarText: Color,
    val navBg: Color,
    val navActiveBg: Color,
    val navActiveText: Color,
    val playerBg: Color,
    val fabBg: Color,
    val fabText: Color,
    val scrim: Color,
)

/** Shape and elevation tokens (`--radius-card`, `--card-shadow`, `--cover-radius`). */
@Immutable
data class SbShape(
    val cardRadiusDp: Int,
    val coverRadiusDp: Int,
    val cardShadowDp: Int,
)

private fun c(hex: Long) = Color(0xFF000000 or hex)

internal val ModernColors = SbColors(
    isDark = true,
    bg = c(0x0F1014), surface = c(0x1A1C22), surface2 = c(0x1E2027), chip = c(0x23262E),
    border = c(0x2A2D35), borderStrong = c(0x3A3E49),
    text = c(0xF2F3F5), text2 = c(0xD4D7DD), muted = c(0xA7ADB8), dim = c(0x6F7682),
    accent = c(0xF5B041), accentText = c(0xF5B041), onAccent = c(0x1A1206),
    danger = c(0xF85149), dangerBg = c(0x2B1519), dangerBorder = c(0x7A2E3A), dangerText = c(0xFFB4B4),
    ok = c(0x7FD8A0), okBg = c(0x17301F), warn = c(0xD29922),
    topbarBg = c(0x0F1014), topbarText = c(0xF2F3F5),
    navBg = c(0x0F1014), navActiveBg = Color.Transparent, navActiveText = c(0xF5B041),
    playerBg = c(0x2A2320), fabBg = c(0xF5B041), fabText = c(0x1A1206),
    scrim = Color(0x99000000),
)

internal val ClassicLightColors = SbColors(
    isDark = false,
    bg = c(0xF1F1F1), surface = c(0xFFFFFF), surface2 = c(0xFFFFFF), chip = c(0xEEEEEE),
    border = c(0xE0E0E0), borderStrong = c(0xBDBDBD),
    text = c(0x212121), text2 = c(0x424242), muted = c(0x616161), dim = c(0x616161),
    accent = c(0xC2570C), accentText = c(0xA84A0A), onAccent = c(0xFFFFFF),
    danger = c(0xD93025), dangerBg = c(0xFDECEA), dangerBorder = c(0xE8A09A), dangerText = c(0xB3261E),
    ok = c(0x1E7A46), okBg = c(0xE3F4E9), warn = c(0xB26A00),
    topbarBg = c(0xC2570C), topbarText = c(0xFFFFFF),
    navBg = c(0xFFFFFF), navActiveBg = c(0xEEEEEE), navActiveText = c(0xA84A0A),
    playerBg = c(0xFFFFFF), fabBg = c(0xC2570C), fabText = c(0xFFFFFF),
    scrim = Color(0x99000000),
)

internal val ClassicDarkColors = SbColors(
    isDark = true,
    bg = c(0x121212), surface = c(0x1E1E1E), surface2 = c(0x1E1E1E), chip = c(0x2A2A2A),
    border = c(0x2A2A2A), borderStrong = c(0x3A3A3A),
    text = c(0xECECEC), text2 = c(0xCFCFCF), muted = c(0xB3B3B3), dim = c(0x9E9E9E),
    accent = c(0xF08A3E), accentText = c(0xF08A3E), onAccent = c(0x1A0D03),
    danger = c(0xF85149), dangerBg = c(0x2B1519), dangerBorder = c(0x7A2E3A), dangerText = c(0xFFB4B4),
    ok = c(0x7FD8A0), okBg = c(0x17301F), warn = c(0xD29922),
    topbarBg = c(0x212121), topbarText = c(0xECECEC),
    navBg = c(0x1A1A1A), navActiveBg = c(0x2A2A2A), navActiveText = c(0xF08A3E),
    playerBg = c(0x212121), fabBg = c(0xF08A3E), fabText = c(0x1A0D03),
    scrim = Color(0x99000000),
)

fun Palette.colors(): SbColors = when (this) {
    Palette.ModernDark -> ModernColors
    Palette.ClassicLight -> ClassicLightColors
    Palette.ClassicDark -> ClassicDarkColors
}

fun Palette.shape(): SbShape = when (this) {
    Palette.ModernDark -> SbShape(cardRadiusDp = 8, coverRadiusDp = 8, cardShadowDp = 0)
    Palette.ClassicLight -> SbShape(cardRadiusDp = 2, coverRadiusDp = 2, cardShadowDp = 2)
    Palette.ClassicDark -> SbShape(cardRadiusDp = 2, coverRadiusDp = 2, cardShadowDp = 0)
}
