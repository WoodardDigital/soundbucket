package com.woodarddigital.soundbucket.nfc

import android.nfc.NdefMessage
import com.woodarddigital.soundbucket.core.player.PlayKind
import com.woodarddigital.soundbucket.core.player.PlayerState
import com.woodarddigital.soundbucket.core.player.RepeatChoice
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class NfcWriteViewModelTest {
    private val dispatcher = StandardTestDispatcher()
    private var sermonIds = setOf<String>()

    @Before fun setUp() = Dispatchers.setMain(dispatcher)

    @After fun tearDown() = Dispatchers.resetMain()

    private class FakeTagPlay(var current: Boolean? = null, var works: Boolean = true) : TagPlayControl {
        val sets = mutableListOf<Pair<String, Boolean>>()
        override suspend fun current(playlistId: String) = current
        override suspend fun set(playlistId: String, on: Boolean): Boolean { sets += playlistId to on; return works }
    }

    private val tagPlay = FakeTagPlay()

    private fun vm(available: Boolean = true) =
        NfcWriteViewModel(available, "com.example.app", { it in sermonIds }, io = dispatcher, tagPlay = tagPlay)

    private val playlist = NfcTarget(TagKind.Playlist, "p1", "Mix", "", "al1")
    private val liked = NfcTarget(TagKind.Playlist, LikedTagId, "Liked Songs")

    private val song = NfcTarget(TagKind.Track, "t1", "Song", "Band", "al1")
    private val album = NfcTarget(TagKind.Album, "al1", "Album", "Band", "al1")
    private val book = NfcTarget(TagKind.Book, "b1", "Book", "Author", "b1")

    @Test fun `a phone without NFC opens nothing`() {
        val vm = vm(available = false)
        vm.open(song)
        assertNull(vm.state.value)
    }

    @Test fun `an id a tag cannot hold opens nothing`() {
        val vm = vm()
        vm.open(song.copy(id = "has space"))
        assertNull(vm.state.value)
    }

    @Test fun `a song's link follows the repeat switch and has no shuffle`() {
        val vm = vm()
        vm.open(song)
        assertEquals("soundbucket://play/track/t1", vm.state.value!!.link.toUri())
        vm.setRepeat(RepeatChoice.One)
        vm.setShuffle(true)
        assertEquals("soundbucket://play/track/t1?repeat=one", vm.state.value!!.link.toUri())
    }

    @Test fun `an album's link carries repeat and shuffle`() {
        val vm = vm()
        vm.open(album)
        vm.setRepeat(RepeatChoice.All)
        vm.setShuffle(true)
        assertEquals("soundbucket://play/album/al1?repeat=all&shuffle", vm.state.value!!.link.toUri())
    }

    @Test fun `a book has no options`() {
        val vm = vm()
        vm.open(book)
        vm.setRepeat(RepeatChoice.One)
        assertEquals("soundbucket://play/book/b1", vm.state.value!!.link.toUri())
    }

    @Test fun `a tag is written with the link and the app record`() = runTest {
        val vm = vm()
        vm.open(album)
        vm.setRepeat(RepeatChoice.One)
        var written: NdefMessage? = null
        vm.writeWith { written = it; WriteResult.Written }
        assertEquals(NfcPhase.Writing, vm.state.value!!.phase)
        advanceUntilIdle()
        assertEquals(NfcPhase.Done, vm.state.value!!.phase)
        assertEquals("soundbucket://play/album/al1?repeat=one", written!!.records[0].toUri().toString())
        assertEquals("com.example.app", String(written!!.records[1].payload))
    }

    @Test fun `a failed write shows the reason and waits for Try again before taking a tag`() = runTest {
        val vm = vm()
        vm.open(song)
        vm.writeWith { WriteResult.TooSmall(150, 48) }
        advanceUntilIdle()
        val failed = vm.state.value!!
        assertEquals(NfcPhase.Failed, failed.phase)
        assertEquals("This tag is too small. It needs 150 bytes.", NfcText.failure(failed.result!!))
        assertFalse(failed.listening)
        // The bad tag is still on the phone: it is not written again.
        var writes = 0
        vm.writeWith { writes++; WriteResult.Written }
        advanceUntilIdle()
        assertEquals(0, writes)
        assertEquals(NfcPhase.Failed, vm.state.value!!.phase)
        vm.tryAgain()
        assertEquals(NfcPhase.Waiting, vm.state.value!!.phase)
        vm.writeWith { WriteResult.Written }
        advanceUntilIdle()
        assertEquals(NfcPhase.Done, vm.state.value!!.phase)
    }

    @Test fun `a result that arrives after the sheet was closed and opened again is dropped`() = runTest {
        val vm = vm()
        vm.open(song)
        vm.writeWith { WriteResult.Written }
        vm.close()
        vm.open(song)
        advanceUntilIdle()
        assertEquals(NfcPhase.Waiting, vm.state.value!!.phase)
        assertNull(vm.state.value!!.result)
    }

    @Test fun `a second tag is ignored while one is being written and after success`() = runTest {
        val vm = vm()
        vm.open(song)
        var writes = 0
        vm.writeWith { writes++; WriteResult.Written }
        vm.writeWith { writes++; WriteResult.Written }
        advanceUntilIdle()
        vm.writeWith { writes++; WriteResult.Written }
        advanceUntilIdle()
        assertEquals(1, writes)
        assertFalse(vm.state.value!!.listening)
    }

    @Test fun `options can change after a failure but not while writing`() = runTest {
        val vm = vm()
        vm.open(album)
        vm.writeWith { WriteResult.Written }
        vm.setShuffle(true)
        advanceUntilIdle()
        assertFalse(vm.state.value!!.shuffle)
    }

    @Test fun `an exception from the tag is a failure, not a crash`() = runTest {
        val vm = vm()
        vm.open(song)
        vm.writeWith { throw IllegalStateException("tag gone") }
        advanceUntilIdle()
        assertEquals(WriteResult.Failed, vm.state.value!!.result)
    }

    @Test fun `closing the sheet stops listening`() = runTest {
        val vm = vm()
        vm.open(song)
        vm.close()
        assertNull(vm.state.value)
        var writes = 0
        vm.writeWith { writes++; WriteResult.Written }
        advanceUntilIdle()
        assertEquals(0, writes)
    }

    @Test fun `the loaded song, book and sermon become targets`() = runTest {
        sermonIds = setOf("s1")
        val vm = vm()
        vm.openLoaded(PlayerState(kind = PlayKind.Track, trackId = "t9", mediaId = "t9", title = "T", albumId = "al9"))
        advanceUntilIdle()
        assertEquals(TagKind.Track, vm.state.value!!.target.kind)
        assertEquals("t9", vm.state.value!!.target.id)
        vm.openLoaded(PlayerState(kind = PlayKind.Book, bookId = "s1", mediaId = "s1", title = "S"))
        advanceUntilIdle()
        assertEquals(TagKind.Sermon, vm.state.value!!.target.kind)
        vm.openLoaded(PlayerState(kind = PlayKind.Book, bookId = "b1", mediaId = "b1", title = "B"))
        advanceUntilIdle()
        assertEquals(TagKind.Book, vm.state.value!!.target.kind)
        vm.openLoaded(PlayerState(kind = PlayKind.Episode, mediaId = "e1", title = "E"))
        advanceUntilIdle()
        assertEquals(TagKind.Episode, vm.state.value!!.target.kind)
    }

    @Test fun `a playlist sheet has the switch, and Liked Songs and other kinds have none`() = runTest {
        val vm = vm()
        vm.open(playlist)
        assertTrue(vm.state.value!!.canShareWithOthers && vm.state.value!!.othersCanUse)
        vm.open(liked)
        assertFalse(vm.state.value!!.canShareWithOthers)
        vm.open(album)
        assertFalse(vm.state.value!!.canShareWithOthers)
        vm.setOthersCanUse(false)
        advanceUntilIdle()
        assertTrue(tagPlay.sets.isEmpty())
    }

    @Test fun `the switch starts as the server has it`() = runTest {
        val on = vm().also { tagPlay.current = true; it.open(playlist); advanceUntilIdle() }
        assertTrue(on.state.value!!.othersCanUse)
        assertEquals(true, on.state.value!!.othersServer)
        tagPlay.current = false
        val off = vm().also { it.open(playlist); advanceUntilIdle() }
        assertFalse(off.state.value!!.othersCanUse)
        assertEquals(false, off.state.value!!.othersServer)
        // Never set, or not known: on, and not yet on the server.
        tagPlay.current = null
        val unknown = vm().also { it.open(playlist); advanceUntilIdle() }
        assertTrue(unknown.state.value!!.othersCanUse)
        assertNull(unknown.state.value!!.othersServer)
    }

    @Test fun `a playlist the owner turned off stays off when a tag is written`() = runTest {
        tagPlay.current = false
        val vm = vm()
        vm.open(playlist)
        advanceUntilIdle()
        vm.writeWith { WriteResult.Written }
        advanceUntilIdle()
        assertEquals(NfcPhase.Done, vm.state.value!!.phase)
        assertTrue(tagPlay.sets.isEmpty())
        assertFalse(vm.state.value!!.othersCanUse)
    }

    @Test fun `the switch calls the server on and off`() = runTest {
        val vm = vm()
        vm.open(playlist)
        vm.setOthersCanUse(false)
        advanceUntilIdle()
        vm.setOthersCanUse(true)
        advanceUntilIdle()
        assertEquals(listOf("p1" to false, "p1" to true), tagPlay.sets)
        assertEquals(true, vm.state.value!!.othersServer)
        assertNull(vm.state.value!!.othersNote)
    }

    @Test fun `a failed turn-off puts the switch back on with a note`() = runTest {
        tagPlay.current = true
        val vm = vm()
        vm.open(playlist)
        advanceUntilIdle()
        tagPlay.works = false
        vm.setOthersCanUse(false)
        advanceUntilIdle()
        assertTrue(vm.state.value!!.othersCanUse)
        assertEquals(NfcText.OthersOffFailed, vm.state.value!!.othersNote)
    }

    @Test fun `a failed turn-on after it was off puts the switch back off with a note`() = runTest {
        tagPlay.current = false
        val vm = vm()
        vm.open(playlist)
        advanceUntilIdle()
        tagPlay.works = false
        vm.setOthersCanUse(true)
        advanceUntilIdle()
        assertFalse(vm.state.value!!.othersCanUse)
        assertEquals(NfcText.OthersOnFailed, vm.state.value!!.othersNote)
    }

    @Test fun `the first written tag turns it on when the server has never had it set`() = runTest {
        val vm = vm()
        vm.open(playlist)
        advanceUntilIdle()
        vm.writeWith { WriteResult.Written }
        // Nothing is set while the tag is being written.
        assertTrue(tagPlay.sets.isEmpty())
        advanceUntilIdle()
        assertEquals(listOf("p1" to true), tagPlay.sets)
        assertEquals(NfcPhase.Done, vm.state.value!!.phase)
    }

    @Test fun `a tag that failed to write does not turn sharing on`() = runTest {
        val vm = vm()
        vm.open(playlist)
        advanceUntilIdle()
        vm.writeWith { WriteResult.Lost }
        advanceUntilIdle()
        assertEquals(NfcPhase.Failed, vm.state.value!!.phase)
        assertTrue(tagPlay.sets.isEmpty())
    }

    @Test fun `nothing is set when the server already has it on`() = runTest {
        tagPlay.current = true
        val vm = vm()
        vm.open(playlist)
        advanceUntilIdle()
        vm.writeWith { WriteResult.Written }
        advanceUntilIdle()
        assertTrue(tagPlay.sets.isEmpty())
    }

    @Test fun `a successful write with a failing setting is Done with a note`() = runTest {
        tagPlay.works = false
        val vm = vm()
        vm.open(playlist)
        advanceUntilIdle()
        vm.writeWith { WriteResult.Written }
        advanceUntilIdle()
        assertEquals(NfcPhase.Done, vm.state.value!!.phase)
        assertEquals(NfcText.OthersOnFailed, vm.state.value!!.othersNote)
        // Shown as it is: on, so the person can see the tag is for their account only.
        assertTrue(vm.state.value!!.othersCanUse)
    }

    @Test fun `quick switching is sent one call at a time and ends matching the switch`() = runTest {
        val gated = GatedTagPlay()
        gated.current = true
        val vm = NfcWriteViewModel(true, "com.example.app", { false }, io = dispatcher, tagPlay = gated)
        vm.open(playlist)
        advanceUntilIdle()
        vm.setOthersCanUse(false)
        advanceUntilIdle()
        vm.setOthersCanUse(true)
        vm.setOthersCanUse(false)
        vm.setOthersCanUse(true)
        advanceUntilIdle()
        assertEquals(listOf(false), gated.calls)
        gated.gates.removeFirst().complete(true)
        advanceUntilIdle()
        // The switch moved on meanwhile: one more call, after the first finished.
        assertEquals(listOf(false, true), gated.calls)
        gated.gates.removeFirst().complete(true)
        advanceUntilIdle()
        assertEquals(1, gated.maxActive)
        assertEquals(true, vm.state.value!!.othersServer)
        assertTrue(vm.state.value!!.othersCanUse)
    }

    @Test fun `a setting result that arrives after the sheet closed is dropped`() = runTest {
        val gated = GatedTagPlay()
        gated.current = true
        val vm = NfcWriteViewModel(true, "com.example.app", { false }, io = dispatcher, tagPlay = gated)
        vm.open(playlist)
        advanceUntilIdle()
        vm.setOthersCanUse(false)
        advanceUntilIdle()
        vm.close()
        vm.open(playlist)
        advanceUntilIdle()
        gated.gates.removeFirst().complete(false)
        advanceUntilIdle()
        assertNull(vm.state.value!!.othersNote)
    }

    private class GatedTagPlay : TagPlayControl {
        var current: Boolean? = null
        val calls = mutableListOf<Boolean>()
        val gates = ArrayDeque<kotlinx.coroutines.CompletableDeferred<Boolean>>()
        private var active = 0
        var maxActive = 0
        override suspend fun current(playlistId: String) = current
        override suspend fun set(playlistId: String, on: Boolean): Boolean {
            calls += on
            active++
            maxActive = maxOf(maxActive, active)
            val gate = kotlinx.coroutines.CompletableDeferred<Boolean>()
            gates.addLast(gate)
            return try { gate.await() } finally { active-- }
        }
    }
}
