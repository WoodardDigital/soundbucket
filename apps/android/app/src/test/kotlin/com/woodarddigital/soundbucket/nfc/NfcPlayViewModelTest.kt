package com.woodarddigital.soundbucket.nfc

import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.player.NoopPlayerClient
import com.woodarddigital.soundbucket.core.player.PlayerClient
import com.woodarddigital.soundbucket.core.player.QueueContext
import com.woodarddigital.soundbucket.core.player.RepeatChoice
import com.woodarddigital.soundbucket.music.MusicFixtures
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

private class PlaysPlayer : PlayerClient by NoopPlayerClient {
    val calls = mutableListOf<String>()
    var lastContext: QueueContext? = null

    override fun playTracks(tracks: List<TrackSummary>, context: QueueContext, startTrackId: String?, shuffle: Boolean?, repeat: RepeatChoice?) {
        lastContext = context
        calls += "tracks:${tracks.joinToString(",") { it.id }}:start=$startTrackId:shuffle=$shuffle:repeat=${repeat?.wire}"
    }

    override fun playBook(itemId: String, autoplay: Boolean, startMs: Long?) { calls += "book:$itemId:$startMs" }
    override fun playEpisode(episodeId: String, autoplay: Boolean, startMs: Long?) { calls += "episode:$episodeId" }
}

private class FakeTagItems : TagItems {
    var track: TagLookup<TrackSummary> = TagLookup.NotFound
    var album: TagLookup<TagQueue> = TagLookup.NotFound
    var playlist: TagLookup<TagQueue> = TagLookup.NotFound
    var liked: TagLookup<TagQueue> = TagLookup.NotFound
    var book: TagLookup<Unit> = TagLookup.NotFound
    var sermon: TagLookup<Unit> = TagLookup.NotFound
    var episode: TagLookup<Unit> = TagLookup.NotFound
    val asked = mutableListOf<String>()

    override suspend fun track(id: String) = track.also { asked += "track:$id" }
    override suspend fun album(id: String) = album.also { asked += "album:$id" }
    override suspend fun playlist(id: String) = playlist.also { asked += "playlist:$id" }
    override suspend fun liked() = liked.also { asked += "liked" }
    override suspend fun book(id: String) = book.also { asked += "book:$id" }
    override suspend fun sermon(id: String) = sermon.also { asked += "sermon:$id" }
    override suspend fun episode(id: String) = episode.also { asked += "episode:$id" }
}

@OptIn(ExperimentalCoroutinesApi::class)
class NfcPlayViewModelTest {
    private val items = FakeTagItems()
    private val player = PlaysPlayer()
    private var signedIn = true

    @Before fun setUp() = Dispatchers.setMain(StandardTestDispatcher())

    @After fun tearDown() = Dispatchers.resetMain()

    private var now = 0L
    private var built = 0

    private fun vm() = NfcPlayViewModel({ signedIn }, { built++; items }, { built++; player }, { now })

    private val song = MusicFixtures.track(1)
    private val songs = listOf(MusicFixtures.track(1), MusicFixtures.track(2))
    private val queue = TagQueue(QueueContext("album", "al1", "Album"), songs)

    private suspend fun TestScope.tap(vm: NfcPlayViewModel, uri: String?): String? {
        vm.onLink(uri)
        advanceUntilIdle()
        return runCatching { kotlinx.coroutines.withTimeoutOrNull(1) { vm.messages.first() } }.getOrNull()
    }

    @Test fun `a song on repeat plays as a one song queue with repeat one`() = runTest {
        items.track = TagLookup.Found(song)
        val msg = tap(vm(), "soundbucket://play/track/${song.id}?repeat=one")
        assertEquals(listOf("tracks:${song.id}:start=${song.id}:shuffle=null:repeat=one"), player.calls)
        assertEquals(null, msg)
    }

    @Test fun `a song without options sets repeat off`() = runTest {
        items.track = TagLookup.Found(song)
        tap(vm(), "soundbucket://play/track/${song.id}")
        assertEquals(listOf("tracks:${song.id}:start=${song.id}:shuffle=null:repeat=off"), player.calls)
    }

    @Test fun `an album plays with its repeat and shuffle`() = runTest {
        items.album = TagLookup.Found(queue)
        tap(vm(), "soundbucket://play/album/al1?repeat=all&shuffle")
        assertEquals(listOf("tracks:${songs.joinToString(",") { it.id }}:start=null:shuffle=true:repeat=all"), player.calls)
        assertEquals(queue.context, player.lastContext)
        assertEquals(listOf("album:al1"), items.asked)
    }

    @Test fun `a playlist plays with shuffle off when the tag has none`() = runTest {
        items.playlist = TagLookup.Found(TagQueue(QueueContext("playlist", "p1", "Mix"), songs))
        tap(vm(), "soundbucket://play/playlist/p1")
        assertEquals(listOf("tracks:${songs.joinToString(",") { it.id }}:start=null:shuffle=false:repeat=off"), player.calls)
    }

    @Test fun `liked songs are asked for by their own call`() = runTest {
        items.liked = TagLookup.Found(TagQueue(QueueContext("liked", "liked", "Liked Songs"), songs))
        tap(vm(), "soundbucket://play/playlist/liked?repeat=one")
        assertEquals(listOf("liked"), items.asked)
        assertEquals(1, player.calls.size)
    }

    @Test fun `books, sermons and episodes resume where they were`() = runTest {
        items.book = TagLookup.Found(Unit)
        items.sermon = TagLookup.Found(Unit)
        items.episode = TagLookup.Found(Unit)
        val vm = vm()
        tap(vm, "soundbucket://play/book/b1")
        tap(vm, "soundbucket://play/sermon/s1")
        tap(vm, "soundbucket://play/episode/e1")
        assertEquals(listOf("book:b1:null", "book:s1:null", "episode:e1"), player.calls)
    }

    @Test fun `signed out says so and plays nothing`() = runTest {
        signedIn = false
        items.track = TagLookup.Found(song)
        assertEquals(NfcText.SignIn, tap(vm(), "soundbucket://play/track/${song.id}"))
        assertTrue(player.calls.isEmpty())
        assertTrue(items.asked.isEmpty())
    }

    @Test fun `a missing item says it is not in the library`() = runTest {
        assertEquals(NfcText.NotFound, tap(vm(), "soundbucket://play/album/al1"))
        assertTrue(player.calls.isEmpty())
    }

    @Test fun `no connection says so`() = runTest {
        items.album = TagLookup.Offline
        assertEquals(NfcText.Network, tap(vm(), "soundbucket://play/album/al1"))
    }

    @Test fun `another failure says it could not play`() = runTest {
        items.episode = TagLookup.Failed
        assertEquals(NfcText.CouldntPlay, tap(vm(), "soundbucket://play/episode/e1"))
    }

    @Test fun `an empty album or playlist says so`() = runTest {
        items.album = TagLookup.Found(TagQueue(QueueContext("album", "al1", "A"), emptyList()))
        items.playlist = TagLookup.Found(TagQueue(QueueContext("playlist", "p1", "P"), emptyList()))
        val vm = vm()
        assertEquals(NfcText.EmptyAlbum, tap(vm, "soundbucket://play/album/al1"))
        assertEquals(NfcText.EmptyPlaylist, tap(vm, "soundbucket://play/playlist/p1"))
        assertTrue(player.calls.isEmpty())
    }

    @Test fun `the same link twice within two seconds plays once`() = runTest {
        items.album = TagLookup.Found(queue)
        val vm = vm()
        tap(vm, "soundbucket://play/album/al1")
        now = 1_500
        tap(vm, "soundbucket://play/album/al1")
        assertEquals(1, player.calls.size)
        now = 3_600
        tap(vm, "soundbucket://play/album/al1")
        assertEquals(2, player.calls.size)
    }

    @Test fun `a different link right after replaces the first`() = runTest {
        items.album = TagLookup.Found(queue)
        items.book = TagLookup.Found(Unit)
        val vm = vm()
        tap(vm, "soundbucket://play/album/al1")
        now = 100
        tap(vm, "soundbucket://play/book/b1")
        assertEquals(2, player.calls.size)
    }

    @Test fun `a restricted session gets the sign in message and plays nothing`() = runTest {
        // The app's "signed in" is false for a session held at two-factor set-up.
        signedIn = false
        items.book = TagLookup.Found(Unit)
        assertEquals(NfcText.SignIn, tap(vm(), "soundbucket://play/book/b1"))
        assertTrue(player.calls.isEmpty())
    }

    @Test fun `the player and the lookups are not built until a signed in tap`() = runTest {
        signedIn = false
        tap(vm(), "soundbucket://play/book/b1")
        assertEquals(0, built)
        signedIn = true
        items.book = TagLookup.Found(Unit)
        now = 10_000
        val v = vm()
        tap(v, "soundbucket://play/book/b1")
        assertTrue(built > 0)
    }

    @Test fun `a link that is not a play link does nothing`() = runTest {
        val vm = vm()
        assertEquals(null, tap(vm, "soundbucket://invite/abc"))
        assertEquals(null, tap(vm, null))
        assertEquals(null, tap(vm, "soundbucket://play/track/bad id"))
        assertTrue(player.calls.isEmpty() && items.asked.isEmpty())
    }
}
