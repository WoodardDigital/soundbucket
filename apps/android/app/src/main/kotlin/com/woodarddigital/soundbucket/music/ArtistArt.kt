package com.woodarddigital.soundbucket.music

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import com.woodarddigital.soundbucket.core.designsystem.CoverRef
import com.woodarddigital.soundbucket.core.designsystem.LocalSbLoadCovers
import com.woodarddigital.soundbucket.core.designsystem.coverColors
import com.woodarddigital.soundbucket.core.designsystem.initialOf
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ArtistSummary
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.core.network.coverUrl

/**
 * The album cover that stands in for [artist], or null for the lettered avatar.
 *
 * Online it is the artist's own `coverAlbumId` + `coverHash` from the server. Offline only a downloaded album's cover is
 * known to be on the phone (downloads prefetch their covers), so: the artist's cover if that album is downloaded, else
 * the cover of a downloaded album by this artist (newest year first, then title, so it is stable), else null.
 */
fun artistCover(artist: ArtistSummary, offline: Boolean, downloaded: List<AlbumSummary>): CoverRef? {
    val own = artist.coverAlbumId?.let { id -> artist.coverHash?.let { CoverRef(id, it) } }
    if (!offline) return own
    if (own != null && downloaded.any { it.id == own.id }) return own
    return downloaded
        .filter { it.albumArtist.id == artist.id && it.coverHash != null }
        .sortedWith(compareBy<AlbumSummary> { it.year == null }.thenByDescending { it.year }.thenBy { it.title.lowercase() }.thenBy { it.id })
        .firstOrNull()
        ?.let { CoverRef(it.id, it.coverHash) }
}

/** [artists] with the cover fields replaced by what [artistCover] picks (both null when the avatar falls back to the letter). */
fun withArtistCovers(artists: List<ArtistSummary>, offline: Boolean, downloaded: List<AlbumSummary>): List<ArtistSummary> =
    artists.map { a ->
        val cover = artistCover(a, offline, downloaded)
        if (cover?.id == a.coverAlbumId && cover?.hash == a.coverHash) a else a.copy(coverAlbumId = cover?.id, coverHash = cover?.hash)
    }

fun withArtistCover(artist: ArtistSummary, offline: Boolean, downloaded: List<AlbumSummary>): ArtistSummary =
    withArtistCovers(listOf(artist), offline, downloaded).single()

/** The cover to draw for an already-resolved artist (see [withArtistCovers]), or null for the letter. */
fun ArtistSummary.avatarCover(): CoverRef? = coverAlbumId?.let { id -> coverHash?.let { CoverRef(id, it) } }

/**
 * The round artist avatar: the album cover when [cover] is set, else the first letter of [name]. The letter stays underneath
 * until the image has loaded, so a slow or failed load never leaves an empty circle.
 */
@Composable
fun ArtistAvatar(name: String, cover: CoverRef?, size: Dp, coverSize: CoverSize, modifier: Modifier = Modifier) {
    if (cover == null) {
        MusicLetterAvatar(name, size, modifier.testTag(ArtistAvatarTags.Letter))
        return
    }
    val colors = remember(name) { coverColors(name) }
    var loaded by remember(cover, coverSize) { mutableStateOf(false) }
    Box(
        modifier.size(size).clip(CircleShape).background(colors.bg).testTag(ArtistAvatarTags.Art),
        contentAlignment = Alignment.Center,
    ) {
        if (!loaded) {
            Text(
                initialOf(name),
                color = colors.fg,
                fontFamily = FontFamily.Serif,
                fontWeight = FontWeight.SemiBold,
                fontSize = (size.value * 0.42f).sp,
            )
        }
        if (LocalSbLoadCovers.current && !LocalInspectionMode.current) {
            AsyncImage(
                model = coverUrl(cover.id, cover.hash, coverSize),
                contentDescription = null,
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Crop,
                onSuccess = { loaded = true },
            )
        }
    }
}

object ArtistAvatarTags {
    const val Art = "artist_avatar_art"
    const val Letter = "artist_avatar_letter"
}
