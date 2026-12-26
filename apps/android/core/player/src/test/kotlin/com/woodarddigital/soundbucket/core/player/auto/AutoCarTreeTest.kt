package com.woodarddigital.soundbucket.core.player.auto

import android.os.Bundle
import android.provider.MediaStore
import androidx.media3.common.util.UnstableApi
import com.woodarddigital.soundbucket.core.model.ArtistSummary
import com.woodarddigital.soundbucket.core.model.EpisodeProgress
import com.woodarddigital.soundbucket.core.model.ItemProgress
import com.woodarddigital.soundbucket.core.model.PersonRef
import com.woodarddigital.soundbucket.core.model.SermonProgress
import com.woodarddigital.soundbucket.core.model.SermonSummary
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

private fun sermon(id: String, title: String = "Sermon $id", preacher: PersonRef? = PersonRef("p1", "Pastor Example")) = SermonSummary(
    id = id, libraryId = "l-sermons", title = title, preacher = preacher, durationMs = 600_000, coverHash = "h$id",
    progress = SermonProgress(0, 600_000, played = false, updatedAt = 1),
)

private fun artist(id: String, name: String) = ArtistSummary(id = id, libraryId = "l1", name = name, albumCount = 1, coverAlbumId = "a-$id", coverHash = "h")

/** Sermons, voice requests, the empty request, episode lookup and the added music nodes. */
@UnstableApi
@RunWith(RobolectricTestRunner::class)
class AutoCarTreeTest {
    private val source = FakeAutoSource()
    private val tree = AutoBrowseTree(source, CoverUris("com.test.covers"), AutoIcons("com.test"))

    private fun ids(items: List<androidx.media3.common.MediaItem>?) = items!!.map { it.mediaId }
    private fun kids(id: String) = runBlocking { tree.children(id, 0, 1000) }
    private fun voice(text: String = "", extras: Bundle? = null) = runBlocking { tree.resolveSearch(VoiceQuery.of(text, extras), null) }

    // --- sermons ---

    @Test fun theSermonsFolderOnlyShowsWhenTheUserHasSermons() {
        assertEquals(listOf("books:recent", "books:series"), ids(kids(AutoIds.BOOKS)))
        source.sermonList = listOf(sermon("s1"))
        assertEquals(listOf("books:recent", "books:series", "books:sermons"), ids(kids(AutoIds.BOOKS)))
    }

    @Test fun sermonsListByPreacherFirstThenRecentSermons() {
        source.sermonList = listOf(sermon("s1"), sermon("s2", preacher = PersonRef("p2", "Another Preacher")), sermon("s3", preacher = null))
        assertEquals(listOf("sermons:preachers", "sermon:s1", "sermon:s2", "sermon:s3"), ids(kids(AutoIds.SERMONS)))
        assertEquals(listOf("preacher:p2", "preacher:p1"), ids(kids(AutoIds.SERMONS_BY_PREACHER)))
        assertEquals(listOf("sermon:s1"), ids(kids("preacher:p1")))
        val item = kids(AutoIds.SERMONS)!![1]
        assertTrue(item.mediaMetadata.isPlayable == true && item.mediaMetadata.isBrowsable == false)
        assertEquals("Pastor Example", item.mediaMetadata.artist.toString())
        assertEquals("content", item.mediaMetadata.artworkUri?.scheme)
    }

    @Test fun withNoPreacherTheByPreacherFolderIsLeftOut() {
        source.sermonList = listOf(sermon("s1", preacher = null))
        assertEquals(listOf("sermon:s1"), ids(kids(AutoIds.SERMONS)))
    }

    @Test fun aSermonIdWorksForItemAndForPlaying() = runBlocking {
        source.sermonList = listOf(sermon("s1"))
        assertEquals("Sermon s1", tree.item("sermon:s1")!!.mediaMetadata.title.toString())
        assertNull(tree.item("sermon:gone"))
        assertEquals("Pastor Example", tree.item("preacher:p1")!!.mediaMetadata.title.toString())
        assertEquals(AutoPlay.Book("s1"), tree.resolve("sermon:s1", null))
    }

    @Test fun sermonsAreSearchableByTitleAndPreacher() = runBlocking {
        source.sermonList = listOf(sermon("s1", "On Grace"))
        assertEquals(listOf("sermon:s1"), tree.search("grace").map { it.mediaId })
        assertEquals(listOf("sermon:s1"), tree.search("pastor").map { it.mediaId })
        assertEquals(AutoPlay.Book("s1"), tree.resolveSearch("on grace", null))
    }

    @Test fun aSermonInContinueListeningUsesTheSermonId() {
        source.sermonList = listOf(sermon("s1"))
        source.continueEntries = listOf(sermon("s1"))
        assertEquals(listOf("downloads", "sermon:s1"), ids(kids(AutoIds.CONTINUE)))
    }

    // --- voice ---

    @Test fun playAShowPlaysItsNewestUnplayedEpisode() {
        source.showList = listOf(show("sh1").copy(title = "Daily Talk"))
        source.showEpisodes = mapOf(
            "sh1" to listOf(
                episode("e3", progress = EpisodeProgress(2000, 2000, isFinished = true)),
                episode("e2"),
                episode("e1"),
            ),
        )
        assertEquals(AutoPlay.Episode("e2"), voice("daily talk"))
    }

    @Test fun playAShowWithEverythingPlayedPlaysTheNewest() {
        source.showList = listOf(show("sh1").copy(title = "Daily Talk"))
        source.showEpisodes = mapOf("sh1" to listOf(episode("e2", progress = EpisodeProgress(2000, 2000, true)), episode("e1", progress = EpisodeProgress(2000, 2000, true))))
        assertEquals(AutoPlay.Episode("e2"), voice("daily talk"))
    }

    @Test fun playASeriesPlaysTheFirstUnfinishedBookInOrder() {
        source.books = listOf(
            book("b2", series = "The Saga", seq = "2"),
            book("b1", series = "The Saga", seq = "1", progress = ItemProgress(10_000, 10_000, isFinished = true)),
            book("b3", series = "The Saga", seq = "3"),
        )
        assertEquals(AutoPlay.Book("b2"), voice("the saga"))
    }

    @Test fun playAFinishedSeriesStartsAtTheFirstBook() {
        source.books = listOf(
            book("b2", series = "The Saga", seq = "2", progress = ItemProgress(1, 1, true)),
            book("b1", series = "The Saga", seq = "1", progress = ItemProgress(1, 1, true)),
        )
        assertEquals(AutoPlay.Book("b1"), voice("the saga"))
    }

    @Test fun anExactTitleBeatsALooseOneAcrossKinds() {
        source.books = listOf(book("b1", "Moonlight Sonata Explained"))
        source.albums = listOf(album("a1", "Moonlight"))
        source.albumTracks = mapOf("a1" to listOf(track("t1", "a1")))
        val play = voice("moonlight") as AutoPlay.Tracks
        assertEquals("a1", play.context.id)
    }

    @Test fun aMusicShapedRequestPlaysMusicEvenWhenABookMatchesToo() {
        source.books = listOf(book("b1", "Thriller"))
        source.albums = listOf(album("a1", "Thriller Live"))
        source.albumTracks = mapOf("a1" to listOf(track("t1", "a1")))
        assertEquals(AutoPlay.Book("b1"), voice("thriller"))
        val extras = Bundle().apply { putString(MediaStore.EXTRA_MEDIA_FOCUS, MediaStore.Audio.Albums.ENTRY_CONTENT_TYPE) }
        val play = voice("thriller", extras) as AutoPlay.Tracks
        assertEquals("album", play.context.type)
        assertEquals("a1", play.context.id)
    }

    @Test fun anArtistRequestPlaysThatArtistsSongs() {
        source.artistList = listOf(artist("ar1", "The Band"))
        source.albums = listOf(album("a1"))
        source.albumTracks = mapOf("a1" to listOf(track("t1", "a1"), track("t2", "a1")))
        val extras = Bundle().apply {
            putString(MediaStore.EXTRA_MEDIA_FOCUS, MediaStore.Audio.Artists.ENTRY_CONTENT_TYPE)
            putString(MediaStore.EXTRA_MEDIA_ARTIST, "The Band")
        }
        val play = voice("the band", extras) as AutoPlay.Tracks
        assertEquals(setOf("t1", "t2"), play.tracks.map { it.id }.toSet())
        assertEquals("artist", play.context.type)
        assertEquals("ar1", play.context.id)
        // with no extras at all the artist's name still finds their songs
        assertEquals(setOf("t1", "t2"), (voice("the band") as AutoPlay.Tracks).tracks.map { it.id }.toSet())
    }

    @Test fun aSongRequestWithAnArtistPicksThatArtistsSong() {
        val other = track("t9", "a2", "Dream").copy(artists = listOf(com.woodarddigital.soundbucket.core.model.ArtistRef("ar9", "Someone Else")), albumArtist = com.woodarddigital.soundbucket.core.model.ArtistRef("ar9", "Someone Else"))
        source.albums = listOf(album("a1"), album("a2"))
        source.albumTracks = mapOf("a2" to listOf(other), "a1" to listOf(track("t1", "a1", "Dream")))
        val extras = Bundle().apply {
            putString(MediaStore.EXTRA_MEDIA_TITLE, "Dream")
            putString(MediaStore.EXTRA_MEDIA_ARTIST, "The Band")
        }
        val play = voice("", extras) as AutoPlay.Tracks
        assertEquals("t1", play.tracks[play.start].id)
    }

    @Test fun aPlaylistAndAGenreRequestUseTheirOwnParts() {
        source.playlistList = listOf(com.woodarddigital.soundbucket.core.model.PlaylistSummary("pl1", "Road Trip", trackCount = 1))
        source.playlistTracks = mapOf("pl1" to listOf(track("t1")))
        val playlist = voice("", Bundle().apply { putString(MediaStore.EXTRA_MEDIA_PLAYLIST, "road trip") }) as AutoPlay.Tracks
        assertEquals("playlist", playlist.context.type)
        source.genreMap = mapOf("Jazz" to listOf(track("j1"), track("j2")))
        val genre = voice("", Bundle().apply { putString(MediaStore.EXTRA_MEDIA_GENRE, "jazz") }) as AutoPlay.Tracks
        assertEquals("genre", genre.context.type)
        assertEquals(setOf("j1", "j2"), genre.tracks.map { it.id }.toSet())
    }

    @Test fun theAssistantExtrasAreParsed() {
        val extras = Bundle().apply {
            putString(MediaStore.EXTRA_MEDIA_FOCUS, MediaStore.Audio.Artists.ENTRY_CONTENT_TYPE)
            putString(MediaStore.EXTRA_MEDIA_ARTIST, "  The Band ")
        }
        val q = VoiceQuery.of("band", extras)
        assertEquals(VoiceFocus.Artist, q.focus)
        assertEquals("The Band", q.artist)
        assertTrue(q.musicShaped)
        assertFalse(VoiceQuery.of("moon", null).musicShaped)
        assertTrue(VoiceQuery.of("", Bundle()).isEmpty)
    }

    @Test fun aRequestNothingMatchesPlaysNothing() {
        source.books = listOf(book("b1", "Moon Book"))
        assertNull(voice("zzz"))
    }

    // --- the empty request ---

    @Test fun anEmptyRequestContinuesListeningFirst() {
        source.continueEntries = listOf(book("b1"), episode("e1"))
        source.liked = listOf(track("t1"))
        assertEquals(AutoPlay.Book("b1"), voice(""))
    }

    @Test fun anEmptyRequestFallsBackToTheSavedSessionThenLikedSongsShuffled() {
        source.liked = (1..30).map { track("t$it") }
        val r = voice("") as AutoPlay.RestoreLast
        val then = r.then as AutoPlay.Tracks
        assertEquals("liked", then.context.type)
        assertEquals((1..30).map { "t$it" }.toSet(), then.tracks.map { it.id }.toSet())
    }

    @Test fun anEmptyRequestWithNoLikesPlaysTheNewestAlbum() {
        source.albums = listOf(album("a1", "Newest"), album("a2"))
        source.albumTracks = mapOf("a1" to listOf(track("t1", "a1")), "a2" to listOf(track("t2", "a2")))
        val then = (voice("") as AutoPlay.RestoreLast).then as AutoPlay.Tracks
        assertEquals("a1", then.context.id)
    }

    @Test fun anEmptyRequestOnAnEmptyCacheLeavesNothingToFallBackTo() {
        assertEquals(AutoPlay.RestoreLast(null), voice(""))
    }

    @Test fun aSermonLeadsTheEmptyRequestToo() {
        source.continueEntries = listOf(sermon("s1"))
        assertEquals(AutoPlay.Book("s1"), voice(""))
    }

    // --- items ---

    @Test fun anyCachedEpisodeIsAnItemNotJustNewOrDownloadedOnes() = runBlocking {
        source.cachedEpisodes = listOf(episode("old1"))
        assertNotNull(tree.item("ep:old1"))
        assertNull(tree.item("ep:nope"))
    }

    // --- more music ---

    @Test fun likedSongsStartWithShuffleAll() = runBlocking {
        source.liked = listOf(track("t1"), track("t2"), track("t3"))
        val rows = kids(AutoIds.LIKED)!!
        assertEquals(listOf(AutoIds.SHUFFLE_LIKED, "t:liked:-:t1", "t:liked:-:t2", "t:liked:-:t3"), ids(rows))
        assertTrue(rows.first().mediaMetadata.isPlayable == true)
        val play = tree.resolve(AutoIds.SHUFFLE_LIKED, null) as AutoPlay.Tracks
        assertEquals(setOf("t1", "t2", "t3"), play.tracks.map { it.id }.toSet())
        assertEquals("liked", play.context.type)
        assertNotNull(tree.item(AutoIds.SHUFFLE_LIKED))
    }

    @Test fun anAlbumsFolderListsEveryCachedAlbumAToZ() {
        source.albums = listOf(album("a1", "Zebra"), album("a2", "apple"), album("a3", "Mango"))
        assertEquals(listOf("al:a2", "al:a3", "al:a1"), ids(kids(AutoIds.ALBUMS_ALL)))
        // Recent albums stay as they were, in the order the source gives
        assertEquals(listOf("al:a1", "al:a2", "al:a3"), ids(kids(AutoIds.ALBUMS)))
    }

    @Test fun artistsOpenToTheirAlbums() = runBlocking {
        source.artistList = listOf(artist("ar2", "Zed"), artist("ar1", "Alpha"))
        source.artistAlbums = mapOf("ar1" to listOf(album("a1")))
        assertEquals(listOf("ar:ar1", "ar:ar2"), ids(kids(AutoIds.ARTISTS)))
        assertEquals(listOf("al:a1"), ids(kids("ar:ar1")))
        assertTrue(kids("ar:ar1")!!.all { it.mediaMetadata.isBrowsable == true })
        assertEquals("Alpha", tree.item("ar:ar1")!!.mediaMetadata.title.toString())
        assertEquals("content", kids(AutoIds.ARTISTS)!!.first().mediaMetadata.artworkUri?.scheme)
    }

    @Test fun theTreeRefreshGoesThroughTheSource() = runBlocking {
        source.refreshedSomething = true
        assertTrue(tree.refresh())
        assertEquals(1, source.refreshCalls)
    }

    @Test fun anExactSongBeatsALongerTitleThatComesFirst() {
        source.albums = listOf(album("a1"), album("a2"))
        source.albumTracks = mapOf("a1" to listOf(track("t1", "a1", "Another Girl")), "a2" to listOf(track("t2", "a2", "Girl")))
        val play = voice("", Bundle().apply { putString(MediaStore.EXTRA_MEDIA_TITLE, "Girl") }) as AutoPlay.Tracks
        assertEquals("t2", play.tracks[play.start].id)
    }

    @Test fun anExactMatchBeyondTheFirstTenLooseOnesStillWins() {
        source.albums = listOf(album("a1"))
        source.albumTracks = mapOf("a1" to (1..12).map { track("l$it", "a1", "Loose Girl $it") } + track("exact", "a1", "Girl"))
        val play = voice("girl") as AutoPlay.Tracks
        assertEquals("exact", play.tracks[play.start].id)
    }

    @Test fun anExactAlbumBeatsALooseOne() {
        source.albums = listOf(album("a1", "Another Girl"), album("a2", "Girl"))
        source.albumTracks = mapOf("a1" to listOf(track("t1", "a1")), "a2" to listOf(track("t2", "a2")))
        val play = voice("", Bundle().apply { putString(MediaStore.EXTRA_MEDIA_ALBUM, "Girl") }) as AutoPlay.Tracks
        assertEquals("a2", play.context.id)
    }

    @Test fun theSignatureChangesOnlyWhenWhatTheCarListsChanges() = runBlocking {
        source.liked = listOf(track("t1"))
        val a = tree.signature()
        assertEquals(a, tree.signature())
        source.liked = listOf(track("t1"), track("t2"))
        assertTrue(a != tree.signature())
    }
}
