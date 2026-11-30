package com.woodarddigital.soundbucket.music

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.dp
import com.woodarddigital.soundbucket.core.designsystem.CoverRef
import com.woodarddigital.soundbucket.core.model.ArtistRef
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.core.network.coverUrl
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test
import com.woodarddigital.soundbucket.music.MusicFixtures as F

/** Which cover stands in for an artist (online and offline), and how the avatar falls back to the initial. */
class ArtistArtTest : ScreenshotTest() {
    private val nina = F.artists[0]
    private val ninaArt = nina.copy(coverAlbumId = "al-new", coverHash = "hn")

    // --- the choice ---

    @Test fun onlineUsesTheServersCoverAndNothingElse() {
        assertEquals(CoverRef("al-new", "hn"), artistCover(ninaArt, offline = false, downloaded = F.albums))
        assertNull(artistCover(nina, offline = false, downloaded = F.albums))
    }

    @Test fun theCoverNeedsBothFields() {
        assertNull(artistCover(nina.copy(coverAlbumId = "al1"), offline = false, downloaded = emptyList()))
        assertNull(artistCover(nina.copy(coverHash = "h"), offline = false, downloaded = emptyList()))
    }

    @Test fun offlineKeepsTheServersCoverWhenThatAlbumIsDownloaded() {
        val downloaded = listOf(F.albums[0].copy(id = "al-new", coverHash = "hn"), F.albums[3])
        assertEquals(CoverRef("al-new", "hn"), artistCover(ninaArt, offline = true, downloaded = downloaded))
    }

    @Test fun offlineUsesADownloadedAlbumByThatArtistWhenTheServersCoverIsNotOnThePhone() {
        // al1 (2021) and al4 (2023) are Nina's; al2 is the Oslo Tapes'. The newest year wins.
        val downloaded = listOf(F.albums[1], F.albums[0], F.albums[3])
        assertEquals(CoverRef("al4", "h4"), artistCover(ninaArt, offline = true, downloaded = downloaded))
        // No cover cached at all gets the same treatment.
        assertEquals(CoverRef("al4", "h4"), artistCover(nina, offline = true, downloaded = downloaded))
    }

    @Test fun offlineWithNothingByThisArtistFallsBackToTheInitial() {
        assertNull(artistCover(ninaArt, offline = true, downloaded = listOf(F.albums[1], F.albums[2])))
        assertNull(artistCover(ninaArt, offline = true, downloaded = emptyList()))
    }

    @Test fun offlineSkipsDownloadedAlbumsWithoutArt() {
        val bare = F.albums[3].copy(coverHash = null)
        assertEquals(CoverRef("al1", "h1"), artistCover(nina, offline = true, downloaded = listOf(bare, F.albums[0])))
        assertNull(artistCover(nina, offline = true, downloaded = listOf(bare)))
    }

    @Test fun anUndatedAlbumLosesToADatedOneAndTiesBreakByTitleThenId() {
        val undated = F.album(8, "Aardvark", F.nina, year = null)
        val dated = F.album(9, "Zebra", F.nina, year = 1999)
        assertEquals("al9", artistCover(nina, true, listOf(undated, dated))?.id)
        val a = F.album(5, "Same", F.nina, year = 2000)
        val b = F.album(4, "Same", F.nina, year = 2000)
        assertEquals("al4", artistCover(nina, true, listOf(a, b))?.id)
    }

    @Test fun anAlbumOnlyAppearedOnDoesNotCountAsByTheArtist() {
        val appearsOn = F.album(7, "Compilation", ArtistRef("va", "Various"))
        assertNull(artistCover(nina, offline = true, downloaded = listOf(appearsOn)))
    }

    @Test fun withArtistCoversRewritesTheFieldsAndKeepsUnchangedRowsAsTheyWere() {
        val out = withArtistCovers(listOf(ninaArt, F.artists[1]), offline = true, downloaded = listOf(F.albums[3]))
        assertEquals("al4" to "h4", out[0].coverAlbumId to out[0].coverHash)
        assertNull(out[1].coverAlbumId)
        assertNull(out[1].coverHash)
        val same = withArtistCovers(listOf(ninaArt), offline = false, downloaded = emptyList())
        assertSame(ninaArt, same.single())
    }

    @Test fun theImageIsTheAlbumCoverKeyedByItsHashLikeAnyAlbumCover() {
        // Same helper and key shape the album tiles use, so one file in Coil's cache serves both.
        val cover = ninaArt.avatarCover()!!
        assertEquals(true, coverUrl(cover.id, cover.hash, CoverSize.Thumb).endsWith("/api/items/al-new/cover?size=thumb&v=hn"))
        assertEquals(CoverRef("al-new", "hn"), cover)
        assertNull(nina.avatarCover())
    }

    // --- the avatar ---

    @Test fun withoutACoverTheAvatarIsTheInitial() {
        screenshots.show(ScreenshotTheme.Modern) { ArtistAvatar("Nina Vale", null, 56.dp, CoverSize.Thumb) }
        screenshots.settle()
        screenshots.compose.onNodeWithTag(ArtistAvatarTags.Letter).assertIsDisplayed()
        screenshots.compose.onNodeWithText("N").assertIsDisplayed()
    }

    @Test fun withACoverButNoImageYetTheInitialStaysUnderneath() {
        // Screenshot tests never fetch covers, which is the same as an image that is slow or has failed.
        screenshots.show(ScreenshotTheme.Modern) { ArtistAvatar("Nina Vale", CoverRef("al1", "h1"), 56.dp, CoverSize.Thumb) }
        screenshots.settle()
        screenshots.compose.onNodeWithTag(ArtistAvatarTags.Art).assertIsDisplayed()
        screenshots.compose.onNodeWithText("N").assertIsDisplayed()
    }
}
