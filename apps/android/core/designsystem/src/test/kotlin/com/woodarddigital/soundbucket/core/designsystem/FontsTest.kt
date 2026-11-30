package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.ui.text.font.FontFamily
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotSame
import org.junit.Test

class FontsTest {
    @Test
    fun modernUsesBundledFonts() {
        assertNotEquals(FontFamily.SansSerif, SbFonts.modernBody)
        assertNotEquals(FontFamily.SansSerif, SbFonts.modernDisplay)
        assertNotEquals(SbFonts.modernBody, SbFonts.modernDisplay)
        assertNotSame(SbFonts.body(ThemeName.Modern), SbFonts.body(ThemeName.Classic))
    }

    @Test
    fun classicStaysSystemSans() {
        assertEquals(FontFamily.SansSerif, SbFonts.body(ThemeName.Classic))
        assertEquals(FontFamily.SansSerif, SbFonts.display(ThemeName.Classic))
    }
}
