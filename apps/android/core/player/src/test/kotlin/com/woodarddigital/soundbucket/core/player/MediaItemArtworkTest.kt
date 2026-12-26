package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ItemDetail
import com.woodarddigital.soundbucket.core.player.auto.CoverUris
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** The now-playing item and the queue rows point at the cover provider, which a head unit can read; without it they keep the cover URL. */
@RunWith(RobolectricTestRunner::class)
class MediaItemArtworkTest {
    private val covers = CoverUris("com.test.covers")

    @Test fun aSongsArtworkIsAProviderUri() {
        val item = trackMediaItem(track("t1").copy(coverHash = "h"), QueueContext("album", "a"), covers = covers)
        val art = item.mediaMetadata.artworkUri!!
        assertEquals("content", art.scheme)
        assertEquals("com.test.covers", art.authority)
        assertEquals("album-1", covers.parse(art)!!.id)
        assertEquals("h", covers.parse(art)!!.hash)
    }

    @Test fun aBookAndAnEpisodeUseTheirOwnCoverIds() {
        val book = bookMediaItem(ItemDetail(id = "b1", libraryId = "l", title = "B", coverHash = "bh"), covers)
        assertEquals("b1", covers.parse(book.mediaMetadata.artworkUri!!)!!.id)
        val ep = EpisodeSummary(id = "e1", podcastId = "p1", libraryId = "l", title = "E", coverHash = "eh")
        val epItem = episodeMediaItem(ep, 1000, covers)
        assertEquals("p1", covers.parse(epItem.mediaMetadata.artworkUri!!)!!.id)
    }

    @Test fun withoutTheProviderTheCoverUrlIsKept() {
        val item = trackMediaItem(track("t1"), QueueContext("album", "a"))
        assertNotEquals("content", item.mediaMetadata.artworkUri!!.scheme)
    }

    @Test fun extrasStillCarryTheCoverIdAndHashForTheAppsOwnUi() {
        val item = trackMediaItem(track("t1").copy(coverHash = "h"), QueueContext("album", "a"), covers = covers)
        assertEquals("album-1", item.mediaMetadata.extras!!.getString(Extras.COVER_ID))
        assertEquals("h", item.mediaMetadata.extras!!.getString(Extras.COVER_HASH))
    }
}
