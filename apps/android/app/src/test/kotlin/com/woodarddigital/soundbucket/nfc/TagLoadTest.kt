package com.woodarddigital.soundbucket.nfc

import com.woodarddigital.soundbucket.core.data.RefreshResult
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

/** How a refresh and the saved copy decide what a tag's item is. */
class TagLoadTest {
    private val saved = "saved"

    private suspend fun run(result: RefreshResult, copy: String?, usable: (String) -> Boolean = { true }) =
        load({ result }, { copy }, usable)

    @Test fun `a good refresh and a saved copy is found`() = runTest {
        assertEquals(TagLookup.Found(saved), run(RefreshResult.Ok(), saved))
    }

    @Test fun `a good refresh with nothing saved is not found`() = runTest {
        assertEquals(TagLookup.NotFound, run(RefreshResult.Ok(), null))
    }

    @Test fun `a 404 or 403 is not found even when a copy is saved`() = runTest {
        assertEquals(TagLookup.NotFound, run(RefreshResult.Error("not_found", "x", 404), saved))
        assertEquals(TagLookup.NotFound, run(RefreshResult.Error("forbidden", "x", 403), saved))
    }

    @Test fun `no connection with a saved copy plays the copy`() = runTest {
        assertEquals(TagLookup.Found(saved), run(RefreshResult.Offline, saved))
    }

    @Test fun `no connection and nothing saved says offline`() = runTest {
        assertEquals(TagLookup.Offline, run(RefreshResult.Offline, null))
    }

    @Test fun `a copy with nothing usable in it does not count when the refresh failed`() = runTest {
        assertEquals(TagLookup.Offline, run(RefreshResult.Offline, saved, usable = { false }))
        // After a good refresh the empty copy is the truth.
        assertEquals(TagLookup.Found(saved), run(RefreshResult.Ok(), saved, usable = { false }))
    }

    @Test fun `another error with nothing saved is a failure`() = runTest {
        assertEquals(TagLookup.Failed, run(RefreshResult.Error("server", "x", 500), null))
    }

    // A song: an older server has no route and answers 404, so the saved copy serves.
    private suspend fun song(result: RefreshResult, copy: String?) =
        load({ result }, { copy }, notFoundIsFinal = { it.status == 403 })

    @Test fun `a song's 404 plays the saved copy, and is not found without one`() = runTest {
        val notFound = RefreshResult.Error("not_found", "x", 404)
        assertEquals(TagLookup.Found(saved), song(notFound, saved))
        assertEquals(TagLookup.NotFound, song(notFound, null))
    }

    @Test fun `a song's 403 is not found even with a saved copy`() = runTest {
        assertEquals(TagLookup.NotFound, song(RefreshResult.Error("forbidden", "x", 403), saved))
    }

    @Test fun `a song that was just fetched is found`() = runTest {
        assertEquals(TagLookup.Found(saved), song(RefreshResult.Ok(), saved))
    }

    // A playlist tag: the member's own first, then what the owner allows.
    private val mine = TagQueue(com.woodarddigital.soundbucket.core.player.QueueContext("playlist", "p1", "Mine"), emptyList())
    private suspend fun playlist(own: TagLookup<TagQueue>, shared: com.woodarddigital.soundbucket.core.data.TagPlaylist): Pair<TagLookup<TagQueue>, Int> {
        var asked = 0
        val r = playlistLookup({ own }, { asked++; shared })
        return r to asked
    }

    @Test fun `an own playlist is played without asking for a shared one`() = runTest {
        val (r, asked) = playlist(TagLookup.Found(mine), com.woodarddigital.soundbucket.core.data.TagPlaylist.NotFound)
        assertEquals(TagLookup.Found(mine), r)
        assertEquals(0, asked)
    }

    @Test fun `no connection for the own playlist does not fall back`() = runTest {
        val (r, asked) = playlist(TagLookup.Offline, com.woodarddigital.soundbucket.core.data.TagPlaylist.NotFound)
        assertEquals(TagLookup.Offline, r)
        assertEquals(0, asked)
    }

    @Test fun `not found falls back to the shared playlist with a neutral queue`() = runTest {
        val song = com.woodarddigital.soundbucket.music.MusicFixtures.track(1)
        val (r, asked) = playlist(TagLookup.NotFound, com.woodarddigital.soundbucket.core.data.TagPlaylist.Found("Road trip", listOf(song)))
        assertEquals(1, asked)
        val q = (r as TagLookup.Found).value
        assertEquals(listOf(song), q.tracks)
        // No playlist id and no history context: the playlist is not this account's.
        assertEquals(com.woodarddigital.soundbucket.core.player.QueueContext("tracks", null, "Road trip"), q.context)
        assertEquals(null, q.context.playContext.type)
    }

    @Test fun `a shared playlist that is off, gone or on an older server is not found`() = runTest {
        assertEquals(TagLookup.NotFound, playlist(TagLookup.NotFound, com.woodarddigital.soundbucket.core.data.TagPlaylist.NotFound).first)
    }

    @Test fun `the shared lookup's connection trouble is reported`() = runTest {
        assertEquals(TagLookup.Offline, playlist(TagLookup.NotFound, com.woodarddigital.soundbucket.core.data.TagPlaylist.Offline).first)
        assertEquals(TagLookup.Failed, playlist(TagLookup.NotFound, com.woodarddigital.soundbucket.core.data.TagPlaylist.Failed).first)
    }
}
