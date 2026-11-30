package com.woodarddigital.soundbucket.core.designsystem

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.core.network.coverUrl

/** Where a cover comes from: an item, album or podcast id plus its `coverHash` (playlists use their `coverAlbumId`). */
data class CoverRef(val id: String, val hash: String? = null)

/**
 * Screenshot and preview tests turn this off so no cover is ever requested; every cover then shows its typographic
 * fallback. In the app it stays on and the Coil singleton loader (see `SoundBucketApp`) does the work.
 */
val LocalSbLoadCovers = staticCompositionLocalOf { true }

/**
 * A square cover. The typographic tile (title lettering on a colour chosen from the title, as the web's `Cover.svelte`)
 * is always drawn underneath and stays visible while the image loads or when it fails. Give it a width; the height
 * follows. [title] is only used for the fallback, the image is decorative.
 */
@Composable
fun SbCover(
    id: String,
    hash: String?,
    title: String,
    size: CoverSize,
    modifier: Modifier = Modifier,
    shape: Shape = RoundedCornerShape(SbTheme.shape.coverRadiusDp.dp),
) {
    val colors = remember(title) { coverColors(title) }
    var loaded by remember(id, hash, size) { mutableStateOf(false) }
    BoxWithConstraints(modifier.aspectRatio(1f).clip(shape).background(colors.bg)) {
        if (!loaded) {
            val fontSize = (maxWidth.value * 0.12f).coerceIn(8f, 34f).sp
            Box(Modifier.fillMaxSize().padding(maxWidth * 0.08f), contentAlignment = Alignment.BottomStart) {
                Text(
                    title,
                    color = colors.fg,
                    fontFamily = FontFamily.Serif,
                    fontWeight = FontWeight.SemiBold,
                    fontSize = fontSize,
                    lineHeight = fontSize * 1.1f,
                    overflow = TextOverflow.Clip,
                )
            }
        }
        if (LocalSbLoadCovers.current && !LocalInspectionMode.current) {
            AsyncImage(
                model = coverUrl(id, hash, size),
                contentDescription = null,
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Crop,
                onSuccess = { loaded = true },
            )
        }
    }
}

/** [SbCover] from a [CoverRef]. */
@Composable
fun SbCover(
    ref: CoverRef,
    title: String,
    size: CoverSize,
    modifier: Modifier = Modifier,
    shape: Shape = RoundedCornerShape(SbTheme.shape.coverRadiusDp.dp),
) = SbCover(ref.id, ref.hash, title, size, modifier, shape)
