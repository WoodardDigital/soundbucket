package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.ui.graphics.toArgb
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ThemeChoiceTest {
    @Test
    fun modernIsAlwaysDark() {
        for (scheme in SchemeChoice.entries) for (dark in listOf(true, false)) {
            assertEquals(Palette.ModernDark, ThemeChoice(ThemeName.Modern, scheme).palette(dark))
        }
    }

    @Test
    fun classicFollowsTheSchemeAndTheDevice() {
        assertEquals(Palette.ClassicLight, ThemeChoice(ThemeName.Classic, SchemeChoice.Light).palette(true))
        assertEquals(Palette.ClassicDark, ThemeChoice(ThemeName.Classic, SchemeChoice.Dark).palette(false))
        assertEquals(Palette.ClassicDark, ThemeChoice(ThemeName.Classic, SchemeChoice.System).palette(true))
        assertEquals(Palette.ClassicLight, ThemeChoice(ThemeName.Classic, SchemeChoice.System).palette(false))
    }

    @Test
    fun idsSavedBeforeTheRenameStillLoad() {
        assertEquals(ThemeName.Modern, ThemeName.fromId("spotify"))
        assertEquals(ThemeName.Classic, ThemeName.fromId("gmusic"))
    }

    @Test
    fun unknownPreferenceValuesFallBackToTheDefaults() {
        assertEquals(ThemeName.Modern, ThemeName.fromId(null))
        assertEquals(ThemeName.Classic, ThemeName.fromId("classic"))
        assertEquals(SchemeChoice.System, SchemeChoice.fromId("nope"))
        assertEquals(SchemeChoice.Dark, SchemeChoice.fromId("dark"))
    }

    @Test
    fun tokensMatchTheWebCss() {
        // Spot checks against apps/web/src/app.css.
        assertEquals(0xFFF5B041.toInt(), ModernColors.accent.toArgb())
        assertEquals(0xFFC2570C.toInt(), ClassicLightColors.topbarBg.toArgb())
        assertEquals(0xFFA84A0A.toInt(), ClassicLightColors.accentText.toArgb())
        assertEquals(0xFFF08A3E.toInt(), ClassicDarkColors.accent.toArgb())
        assertEquals(0xFF212121.toInt(), ClassicDarkColors.topbarBg.toArgb())
        assertTrue(ModernColors.isDark && ClassicDarkColors.isDark)
        assertFalse(ClassicLightColors.isDark)
        assertEquals(2, Palette.ClassicLight.shape().cardRadiusDp)
        assertEquals(8, Palette.ModernDark.shape().cardRadiusDp)
    }
}
