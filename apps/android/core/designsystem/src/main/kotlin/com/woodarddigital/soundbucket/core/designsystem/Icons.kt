package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Fill
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

private fun circle(cx: Int, cy: Int, r: Int) = "M${cx - r} ${cy}a$r $r 0 1 0 ${2 * r} 0a$r $r 0 1 0 ${-2 * r} 0z"

private fun rrect(x: Int, y: Int, w: Int, h: Int, r: Int) =
    "M${x + r} ${y}h${w - 2 * r}a$r $r 0 0 1 $r $r v${h - 2 * r}a$r $r 0 0 1 ${-r} $r h${-(w - 2 * r)}a$r $r 0 0 1 ${-r} ${-r} v${-(h - 2 * r)}a$r $r 0 0 1 $r ${-r}z"

/**
 * The app's icons, drawn from the same 24-unit paths as the mockups (`apps/web/src/lib/ui/icons.ts`). Stroke icons are
 * outlined with round caps; [filled] glyphs (play, filled heart) are solid.
 */
enum class SbIcon(internal val paths: List<String>, internal val filled: Boolean = false) {
    Eye(listOf("M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z", "M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6z")),
    EyeOff(
        listOf(
            "M3 3l18 18M10.6 5.1A9.7 9.7 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4",
            "M6.5 6.6C3.7 8.4 2 12 2 12s3.5 7 10 7c1.6 0 3-.4 4.3-1M9.9 9.9a3 3 0 0 0 4.2 4.2",
        ),
    ),
    Back(listOf("M15 6l-6 6 6 6")),
    Alert(listOf("M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z", "M12 7.5v5M12 16v.01")),
    Shield(listOf("M12 3l8 3v6c0 4.5-3.2 8-8 9-4.8-1-8-4.5-8-9V6z", "M9 12l2.2 2.2L15.5 10")),
    Copy(listOf("M11 9h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z", "M5 15V6a2 2 0 0 1 2-2h8")),
    Check(listOf("M5 12.5l4.5 4.5L19 7.5")),
    Share(listOf(circle(18, 5, 3), circle(6, 12, 3), circle(18, 19, 3), "M8.6 13.5l6.8 4M15.4 6.5l-6.8 4")),

    // Main destinations
    Home(listOf("M3 10.5L12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z")),
    Books(listOf("M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z", "M5 17a3 3 0 0 1 3-3h11")),
    Music(listOf("M9 18V5l11-2v13", circle(6, 18, 3), circle(17, 16, 3))),
    Mic(listOf(rrect(9, 2, 6, 12, 3), "M5 11a7 7 0 0 0 14 0M12 18v4")),
    Library(listOf("M4 4v16M9 4v16M14 4l5 16")),
    Admin(listOf("M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z")),
    Search(listOf(circle(11, 11, 7), "M20 20l-3.5-3.5")),

    // Actions and chrome
    Download(listOf("M12 4v11M7 10l5 5 5-5M5 20h14")),
    Upload(listOf("M12 16V4M7 9l5-5 5 5M5 20h14")),
    Chevron(listOf("M9 6l6 6-6 6")),
    Down(listOf("M6 9l6 6 6-6")),
    Up(listOf("M6 15l6-6 6 6")),
    Close(listOf("M6 6l12 12M18 6L6 18")),
    Plus(listOf("M12 5v14M5 12h14")),
    More(listOf("M12 5v.01M12 12v.01M12 19v.01")),
    Menu(listOf("M4 6h16M4 12h16M4 18h16")),
    Settings(listOf("M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4")),
    Edit(listOf("M4 20h4L19 9l-4-4L4 16z")),
    Trash(listOf("M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3")),
    Bookmark(listOf("M6 3h12v18l-6-4-6 4z")),
    User(listOf(circle(12, 8, 4), "M4 21a8 8 0 0 1 16 0")),
    Logout(listOf("M9 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h4M16 8l4 4-4 4M20 12H9")),
    Wifi(listOf("M2 9a15 15 0 0 1 20 0M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M12 19.5v.01")),
    Pause(listOf("M8 5v14M16 5v14")),
    Shuffle(listOf("M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5")),
    Repeat(listOf("M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3")),
    Playlist(listOf("M4 6h13M4 11h13M4 16h7", "M17 15V4l4 1", circle(15, 16, 2))),
    Album(listOf(circle(12, 12, 9), circle(12, 12, 2))),
    Radio(
        listOf(
            circle(12, 12, 2),
            "M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M4.9 4.9a10 10 0 0 0 0 14.2M19.1 4.9a10 10 0 0 1 0 14.2",
        ),
    ),
    SkipPrev(listOf("M19 5v14L9 12z", "M5 5v14")),
    SkipNext(listOf("M5 5v14l10-7z", "M19 5v14")),
    /** Counter-clockwise arrow (skip back); draw the number over it. */
    Rewind(listOf("M3 12a9 9 0 1 0 3-6.7L3 8", "M3 3v5h5")),
    /** Clockwise arrow (skip forward). */
    Forward(listOf("M21 12a9 9 0 1 1-3-6.7L21 8", "M21 3v5h-5")),
    Moon(listOf("M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z")),
    Chapters(listOf("M8 6h13M8 12h13M8 18h13M3 6v.01M3 12v.01M3 18v.01")),
    Heart(listOf("M12 20.5s-8-4.9-8-11a4.5 4.5 0 0 1 8-2.8 4.5 4.5 0 0 1 8 2.8c0 6.1-8 11-8 11z")),

    // Solid glyphs
    Play(listOf("M7 4.5v15l12.5-7.5z"), filled = true),
    PauseFilled(listOf("M6 5h4v14H6z", "M14 5h4v14h-4z"), filled = true),
    HeartFilled(listOf("M12 20.5s-8-4.9-8-11a4.5 4.5 0 0 1 8-2.8 4.5 4.5 0 0 1 8 2.8c0 6.1-8 11-8 11z"), filled = true),
}

@Composable
fun SbIconView(icon: SbIcon, tint: Color, modifier: Modifier = Modifier, size: Dp = 24.dp, strokeWidth: Float = 2f) {
    val paths = remember(icon) { icon.paths.map { PathParser().parsePathString(it).toPath() } }
    Canvas(modifier.size(size)) {
        val scale = this.size.width / 24f
        withTransform({ scale(scale, scale, pivot = androidx.compose.ui.geometry.Offset.Zero) }) {
            val style = if (icon.filled) Fill else Stroke(strokeWidth, cap = StrokeCap.Round, join = StrokeJoin.Round)
            paths.forEach { drawPath(it, tint, style = style) }
        }
    }
}

/** The bucket mark, same strokes as the web logo (40-unit box). */
@Composable
fun SbLogo(modifier: Modifier = Modifier, size: Dp = 40.dp, tint: Color = SbTheme.colors.accent) {
    val paths = remember {
        listOf(
            "M8 14h24l-2.5 20a3 3 0 0 1-3 2.5h-13a3 3 0 0 1-3-2.5z",
            "M11 14c0-5 4-8 9-8s9 3 9 8",
            "M14 22v6M18 19v12M22 23v5M26 21v8",
        ).map { PathParser().parsePathString(it).toPath() }
    }
    Canvas(modifier.size(size)) {
        val scale = this.size.width / 40f
        withTransform({ scale(scale, scale, pivot = androidx.compose.ui.geometry.Offset.Zero) }) {
            paths.forEach { drawPath(it, tint, style = Stroke(2.5f, cap = StrokeCap.Round, join = StrokeJoin.Round)) }
        }
    }
}

