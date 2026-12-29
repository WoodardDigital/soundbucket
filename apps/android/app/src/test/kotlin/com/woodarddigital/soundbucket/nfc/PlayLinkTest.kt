package com.woodarddigital.soundbucket.nfc

import com.woodarddigital.soundbucket.core.player.RepeatChoice
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlayLinkTest {
    private val uuid = "123e4567-e89b-12d3-a456-426614174000"

    @Test fun `a plain link has no parameters`() {
        assertEquals("soundbucket://play/book/$uuid", PlayLink(TagKind.Book, uuid).toUri())
        assertEquals("soundbucket://play/album/$uuid", PlayLink(TagKind.Album, uuid).toUri())
    }

    @Test fun `only options that apply and are not the default are written`() {
        assertEquals("soundbucket://play/track/$uuid?repeat=one", PlayLink(TagKind.Track, uuid, RepeatChoice.One).toUri())
        assertEquals("soundbucket://play/playlist/$uuid?repeat=all&shuffle", PlayLink(TagKind.Playlist, uuid, RepeatChoice.All, true).toUri())
        assertEquals("soundbucket://play/album/$uuid?shuffle", PlayLink(TagKind.Album, uuid, shuffle = true).toUri())
        // A book has no options, a song has no shuffle and no repeat all.
        assertEquals("soundbucket://play/book/$uuid", PlayLink(TagKind.Book, uuid, RepeatChoice.One, true).toUri())
        assertEquals("soundbucket://play/track/$uuid", PlayLink(TagKind.Track, uuid, RepeatChoice.All, true).toUri())
    }

    @Test fun `every kind and option round trips`() {
        for (kind in TagKind.entries) for (repeat in RepeatChoice.entries) for (shuffle in listOf(false, true)) {
            val link = PlayLink(kind, uuid, repeat, shuffle).normalized()
            assertEquals(link, PlayLink.parse(link.toUri()))
        }
    }

    @Test fun `liked songs and short ids are fine`() {
        assertEquals(PlayLink(TagKind.Playlist, "liked", RepeatChoice.One), PlayLink.parse("soundbucket://play/playlist/liked?repeat=one"))
        assertEquals("b_1-x", PlayLink.parse("soundbucket://play/book/b_1-x")?.id)
    }

    @Test fun `shuffle is read as a flag or as 1 or 0`() {
        assertTrue(PlayLink.parse("soundbucket://play/album/a1?shuffle=1")!!.shuffle)
        assertTrue(PlayLink.parse("soundbucket://play/album/a1?shuffle")!!.shuffle)
        assertFalse(PlayLink.parse("soundbucket://play/album/a1?shuffle=0")!!.shuffle)
        assertNull(PlayLink.parse("soundbucket://play/album/a1?shuffle=yes"))
        assertNull(PlayLink.parse("soundbucket://play/album/a1?shuffle="))
    }

    @Test fun `the scheme and host are not case sensitive`() {
        assertEquals("a1", PlayLink.parse("SoundBucket://PLAY/album/a1")?.id)
    }

    @Test fun `options the kind does not have, and unknown parameters, are refused`() {
        assertNull(PlayLink.parse("soundbucket://play/book/b1?repeat=one"))
        assertNull(PlayLink.parse("soundbucket://play/book/b1?shuffle=1"))
        assertNull(PlayLink.parse("soundbucket://play/episode/e1?shuffle=0"))
        assertNull(PlayLink.parse("soundbucket://play/track/t1?shuffle=1"))
        assertNull(PlayLink.parse("soundbucket://play/album/a1?color=red"))
        assertNull(PlayLink.parse("soundbucket://play/album/a1?repeat=one&x=1"))
    }

    @Test fun `a playlist for a local id has no target`() {
        assertNull(playlistNfcTarget("local-123", "Mine"))
        assertEquals("p1", playlistNfcTarget("p1", "Mine")?.id)
    }

    @Test fun `bad links are refused`() {
        val bad = listOf(
            null, "", "soundbucket://play", "soundbucket://play/", "soundbucket://play/track", "soundbucket://play/track/",
            "soundbucket://play/radio/x1", "soundbucket://play/Track/x1", "soundbucket://play//x1",
            "soundbucket://play/track/x1/extra", "soundbucket://play/track/x1/", "soundbucket://play/track/a b",
            "soundbucket://play/track/a.b", "soundbucket://play/track/a%20b", "soundbucket://play/track/..", "soundbucket://play/track/é1",
            "soundbucket://reset/track/x1", "https://play/track/x1", "soundbucket://play/track/x1#frag",
            "soundbucket://play/album/a1?repeat=sometimes", "soundbucket://play/album/a1?repeat=", "soundbucket://play/track/t1?repeat=all", "soundbucket://play/book/b1?repeat=off",
            "soundbucket://play/album/a1?repeat=one&repeat=off", "soundbucket://play/album/a1?shuffle&shuffle=0",
            "soundbucket://play/track/" + "a".repeat(PlayLink.MAX_ID + 1),
        )
        for (uri in bad) assertNull("should refuse: $uri", PlayLink.parse(uri))
    }

    @Test fun `the longest id read is accepted`() {
        assertEquals(PlayLink.MAX_ID, PlayLink.parse("soundbucket://play/track/" + "a".repeat(PlayLink.MAX_ID))?.id?.length)
    }

    @Test fun `option rules per kind`() {
        assertEquals(listOf(RepeatChoice.Off, RepeatChoice.One), TagOptions.repeatChoices(TagKind.Track))
        assertEquals(RepeatChoice.entries, TagOptions.repeatChoices(TagKind.Album))
        assertEquals(RepeatChoice.entries, TagOptions.repeatChoices(TagKind.Playlist))
        assertFalse(TagOptions.hasShuffle(TagKind.Track))
        assertTrue(TagOptions.hasShuffle(TagKind.Album) && TagOptions.hasShuffle(TagKind.Playlist))
        for (k in listOf(TagKind.Book, TagKind.Sermon, TagKind.Episode)) assertFalse(TagOptions.hasOptions(k))
    }
}
