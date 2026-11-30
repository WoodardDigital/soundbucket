package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.ui.graphics.Color

/** Placeholder tile colours: [bg] fills the tile, [fg] colours the title lettering. */
data class CoverColors(val bg: Color, val fg: Color)

private fun hex(v: Long) = Color(0xFF000000 or v)

private val CoverPalette = listOf(
    hex(0x7A2E3A) to hex(0xF8E9D8),
    hex(0x1F5E57) to hex(0xE3F4EF),
    hex(0x203A5C) to hex(0xDCE7F5),
    hex(0x5C4A1F) to hex(0xF7EDD2),
    hex(0x1E2B4A) to hex(0xDDE6FA),
    hex(0x8A3B12) to hex(0xFFE8D6),
    hex(0x3A1418) to hex(0xF3DADC),
    hex(0x3B3F8F) to hex(0xE7E8FF),
    hex(0x2E5E3A) to hex(0xE4F5E8),
    hex(0x5B3A75) to hex(0xF2E6FA),
    hex(0xC2562B) to hex(0xFFF1E6),
    hex(0x7A5A14) to hex(0xFFF4D9),
)

/**
 * Stable placeholder colours from a hash of the title: the same djb2 over UTF-16 units as `coverColors` in
 * `apps/web/src/lib/format.ts` (32-bit wrap-around), so a cover looks the same on every client.
 */
fun coverColors(title: String): CoverColors {
    var h = 5381
    for (ch in title) h = (h shl 5) + h + ch.code
    val index = (Math.abs(h.toLong()) % CoverPalette.size).toInt()
    val (bg, fg) = CoverPalette[index]
    return CoverColors(bg, fg)
}
