package com.woodarddigital.soundbucket.music

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithText
import androidx.test.core.app.ApplicationProvider
import coil3.ImageLoader
import coil3.SingletonImageLoader
import coil3.asImage
import coil3.decode.DataSource
import coil3.intercept.Interceptor
import coil3.request.ImageRequest
import coil3.request.ImageResult
import coil3.request.SuccessResult
import com.woodarddigital.soundbucket.core.designsystem.LocalSbLoadCovers
import com.woodarddigital.soundbucket.core.model.ArtistDetail
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import org.junit.Assert.assertEquals
import org.junit.After
import org.junit.Before
import org.junit.Test
import com.woodarddigital.soundbucket.music.MusicFixtures as F

/**
 * A fake Coil loader: every cover URL "loads" at once as a gradient chosen from the URL, so no request is ever made and the
 * pictures are the same on every run. The other screenshot tests leave covers off ([LocalSbLoadCovers]) and show the fallback.
 */
class FakeCoverLoader : Interceptor {
    override suspend fun intercept(chain: Interceptor.Chain): ImageResult {
        val request: ImageRequest = chain.request
        val seed = request.data.toString().hashCode()
        val bitmap = Bitmap.createBitmap(96, 96, Bitmap.Config.ARGB_8888)
        val hue = ((seed and 0x7fffffff) % 360).toFloat()
        val paint = Paint().apply {
            shader = LinearGradient(
                0f, 0f, 96f, 96f,
                android.graphics.Color.HSVToColor(floatArrayOf(hue, 0.55f, 0.85f)),
                android.graphics.Color.HSVToColor(floatArrayOf((hue + 40f) % 360f, 0.7f, 0.35f)),
                Shader.TileMode.CLAMP,
            )
        }
        Canvas(bitmap).drawRect(0f, 0f, 96f, 96f, paint)
        return SuccessResult(image = bitmap.asImage(), request = request, dataSource = DataSource.MEMORY)
    }
}

/** Artist art on the Artists tab and the artist header, and the new Playlists tab, in the three themes. */
class ArtistArtScreenshotTest : ScreenshotTest() {
    private val actions = MusicRootActions()

    @Before fun installFakeLoader() {
        val ctx = ApplicationProvider.getApplicationContext<android.content.Context>()
        SingletonImageLoader.setUnsafe(ImageLoader.Builder(ctx).components { add(FakeCoverLoader()) }.build())
    }

    @After fun removeFakeLoader() {
        SingletonImageLoader.reset()
    }

    /** Nina and the Oslo Tapes have art; Kite & Compass has none and keeps its initial. */
    private val withArt = F.artists.mapIndexed { i, a ->
        if (i < 2) a.copy(coverAlbumId = "al${i + 1}", coverHash = "h${i + 1}") else a
    }

    private fun root(tab: MusicTab, block: MusicRootUiState.() -> MusicRootUiState = { this }) =
        MusicRootUiState(
            tab = tab,
            libraries = F.musicLibraries,
            settled = true,
            playlists = if (tab == MusicTab.PLAYLISTS) F.playlists else emptyList(),
            artists = if (tab == MusicTab.ARTISTS) withArt else emptyList(),
        ).block()

    @Test fun artistsTabWithArt() {
        screenshots.assertScreen("music_artists_art") {
            CompositionLocalProvider(LocalSbLoadCovers provides true) { MusicRootContent(root(MusicTab.ARTISTS), actions) }
        }
        screenshots.compose.onNodeWithText("Nina Vale").assertIsDisplayed()
        // Two rows show art; the artist with none keeps the initial.
        assertEquals(2, screenshots.compose.onAllNodesWithTag(ArtistAvatarTags.Art, useUnmergedTree = true).fetchSemanticsNodes().size)
        assertEquals(1, screenshots.compose.onAllNodesWithTag(ArtistAvatarTags.Letter, useUnmergedTree = true).fetchSemanticsNodes().size)
    }

    @Test fun artistHeaderWithArt() {
        val detail = F.artistDetail.copy(artist = withArt[0])
        screenshots.assertScreen("music_artist_art", size = ScreenSize.phoneTall(1300)) {
            CompositionLocalProvider(LocalSbLoadCovers provides true) {
                ArtistContent(ArtistUiState(DetailState.Ready(detail)), {}, {}, {}, {})
            }
        }
        screenshots.compose.onAllNodesWithText("Nina Vale").onFirst().assertIsDisplayed()
        assertEquals(1, screenshots.compose.onAllNodesWithTag(ArtistAvatarTags.Art, useUnmergedTree = true).fetchSemanticsNodes().size)
    }

    @Test fun playlistsTab() {
        screenshots.assertScreen("music_playlists", size = ScreenSize.phoneTall(900)) {
            MusicRootContent(root(MusicTab.PLAYLISTS), actions)
        }
        screenshots.compose.onNodeWithText("Liked Songs").assertIsDisplayed()
        screenshots.compose.onNodeWithText("Forgotten favourites").assertIsDisplayed()
    }

    @Test fun playlistsTabEmptyKeepsTheNewPlaylistButton() {
        screenshots.assertScreen(
            "music_playlists_empty",
            themes = listOf(com.woodarddigital.soundbucket.screenshot.ScreenshotTheme.Modern),
        ) { MusicRootContent(root(MusicTab.PLAYLISTS) { copy(playlists = emptyList()) }, actions) }
        screenshots.compose.onNodeWithText("No playlists yet.").assertIsDisplayed()
    }
}
