package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.ui.graphics.Color
import org.junit.Test
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals

class CoverColorsTest {
    @Test fun deterministic() {
        assertEquals(coverColors("Dune"), coverColors("Dune"))
    }

    // Expected values computed with the web algorithm (apps/web/src/lib/format.ts coverColors) for the same titles.
    @Test fun matchesTheWeb() {
        fun bg(title: String) = coverColors(title).bg
        assertEquals(Color(0xFF1F5E57), bg("Dune")) // index 1
        assertEquals(Color(0xFF203A5C), bg("The Hobbit")) // index 2
        assertEquals(Color(0xFF3A1418), bg("Abbey Road")) // index 6
        assertEquals(Color(0xFF2E5E3A), bg("Kind of Blue")) // index 8
        assertEquals(Color(0xFF3A1418), bg("Éclair ♥")) // index 6, non-ASCII
        assertEquals(Color(0xFF8A3B12), bg("")) // 5381 % 12 = 5
    }

    @Test fun differentTitlesSpread() {
        val colours = listOf("Dune", "The Hobbit", "Abbey Road", "Kind of Blue").map { coverColors(it).bg }.toSet()
        assertNotEquals(1, colours.size)
    }

    @Test fun hugeTitleDoesNotCrash() {
        coverColors("x".repeat(10_000))
    }
}
