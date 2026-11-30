package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.material3.Typography
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

/**
 * Font families per theme. Classic is Roboto, which is the Android system sans, so it needs no files.
 * Modern uses Inter (body) and Space Grotesk (display), bundled as variable `wght` TTFs in `src/main/res/font`
 * (SIL OFL 1.1, see NOTICE.md). Each weight is a variation setting on the same file.
 */
object SbFonts {
    private val weights = listOf(FontWeight.Normal, FontWeight.Medium, FontWeight.SemiBold, FontWeight.Bold)

    @OptIn(ExperimentalTextApi::class)
    private fun variable(resId: Int): FontFamily = FontFamily(
        weights.map { w ->
            Font(resId, weight = w, variationSettings = FontVariation.Settings(FontVariation.weight(w.weight)))
        },
    )

    val modernBody: FontFamily = variable(R.font.inter_variable)
    val modernDisplay: FontFamily = variable(R.font.space_grotesk_variable)
    val classic: FontFamily = FontFamily.SansSerif
    val mono: FontFamily = FontFamily.Monospace

    fun body(theme: ThemeName) = if (theme == ThemeName.Modern) modernBody else classic
    fun display(theme: ThemeName) = if (theme == ThemeName.Modern) modernDisplay else classic
}

/** Sizes follow the mockups: 30 sp wordmark, 26 sp screen titles, 16 sp body and inputs, 13 sp labels, 12 sp captions. */
fun sbTypography(theme: ThemeName): Typography {
    val body = SbFonts.body(theme)
    val display = SbFonts.display(theme)
    fun t(size: Int, weight: FontWeight, family: FontFamily = body, line: Int = (size * 1.4).toInt(), spacing: Double = 0.0) =
        TextStyle(fontFamily = family, fontSize = size.sp, fontWeight = weight, lineHeight = line.sp, letterSpacing = spacing.sp)
    return Typography(
        displaySmall = t(30, FontWeight.Bold, display, 36, -0.6),
        headlineMedium = t(26, FontWeight.Bold, display, 32, -0.26),
        titleLarge = t(22, FontWeight.Bold, display, 28),
        titleMedium = t(16, FontWeight.SemiBold),
        titleSmall = t(14, FontWeight.SemiBold),
        bodyLarge = t(16, FontWeight.Normal),
        bodyMedium = t(14, FontWeight.Normal, line = 21),
        bodySmall = t(13, FontWeight.Normal, line = 19),
        labelLarge = t(16, FontWeight.Bold),
        labelMedium = t(13, FontWeight.SemiBold),
        labelSmall = t(12, FontWeight.Normal, line = 17),
    )
}
