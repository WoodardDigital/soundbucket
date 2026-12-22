package com.woodarddigital.soundbucket.shares

import com.woodarddigital.soundbucket.core.model.ShareLimits
import com.woodarddigital.soundbucket.core.model.ShareStates
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.player.PreviewState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ShareViewModelTest {
    private val repo = FakeShares()
    private val preview = FakePreview()
    private val player = FakePlayer()
    private val network = FakeOnline()
    private var sermonIds = setOf<String>()

    @Before fun setUp() = Dispatchers.setMain(StandardTestDispatcher())

    @After fun tearDown() = Dispatchers.resetMain()

    private fun TestScope.vm(): ShareViewModel {
        val vm = ShareViewModel(repo, preview, player, SermonsIsSermon { it in sermonIds }, network, pollMs = 1_000, maxPolls = 5)
        runCurrent()
        return vm
    }

    private val song = ShareTarget(ShareKind.Track, "t1", "Song", "Band", 200_000, "al1", null)
    private val book = ShareTarget(ShareKind.Book, "b1", "Book", "Author", 7_200_000, "b1", null)

    @Test fun `sharing is hidden until the server says it is on`() = runTest {
        repo.limits = ShareLimits(enabled = false)
        val vm = vm()
        assertFalse(vm.enabled.value)
        vm.open(song)
        assertNull(vm.state.value.sheet)
    }

    @Test fun `it is shown once the limits come back enabled`() = runTest {
        val vm = vm()
        assertTrue(vm.enabled.value)
        assertEquals(30, vm.state.value.limits?.ttlDays)
    }

    @Test fun `a server that cannot be reached leaves it hidden`() = runTest {
        repo.mineError = ApiException.network(java.io.IOException("x"))
        val vm = vm()
        assertFalse(vm.enabled.value)
        repo.mineError = null
        network.flow.value = false
        runCurrent()
        network.flow.value = true
        runCurrent()
        assertTrue(vm.enabled.value)
    }

    @Test fun `opening starts a default selection from 0 when the item is not loaded`() = runTest {
        val vm = vm()
        vm.open(song)
        val sheet = vm.state.value.sheet!!
        assertEquals(0L, sheet.range.startMs)
        assertEquals(30_000L, sheet.range.endMs)
        assertFalse(sheet.loadedInPlayer)
    }

    @Test fun `opening the loaded item starts at the player position`() = runTest {
        player.loadTrack("t1", 200_000)
        player.position = 80_000
        val vm = vm()
        vm.open(song)
        val sheet = vm.state.value.sheet!!
        assertTrue(sheet.loadedInPlayer)
        assertEquals(80_000L, sheet.range.startMs)
        assertEquals(110_000L, sheet.range.endMs)
    }

    @Test fun `another loaded item does not count`() = runTest {
        player.loadTrack("other", 200_000)
        player.position = 80_000
        val vm = vm()
        vm.open(song)
        assertEquals(0L, vm.state.value.sheet!!.range.startMs)
    }

    @Test fun `a spoken item defaults to 60 seconds and Start at current position follows the player`() = runTest {
        player.loadBook("b1", 7_200_000)
        player.position = 1_000_000
        val vm = vm()
        vm.open(book)
        assertEquals(60_000L, vm.state.value.sheet!!.range.lengthMs)
        player.position = 3_000_000
        vm.startAtPosition()
        assertEquals(3_000_000L, vm.state.value.sheet!!.range.startMs)
    }

    @Test fun `Start at current position does nothing when the item is not loaded`() = runTest {
        val vm = vm()
        vm.open(song)
        player.position = 90_000
        vm.startAtPosition()
        assertEquals(0L, vm.state.value.sheet!!.range.startMs)
    }

    @Test fun `nudges and drags edit the range`() = runTest {
        val vm = vm()
        vm.open(song)
        vm.nudgeStart(5_000)
        vm.nudgeEnd(-1_000)
        assertEquals(5_000L, vm.state.value.sheet!!.range.startMs)
        assertEquals(29_000L, vm.state.value.sheet!!.range.endMs)
        vm.dragEnd(100_200f)
        // Past the cap, the start is pushed along.
        assertEquals(100_000L, vm.state.value.sheet!!.range.endMs)
        assertEquals(40_000L, vm.state.value.sheet!!.range.startMs)
        assertEquals(60_000L, vm.state.value.sheet!!.range.lengthMs)
    }

    @Test fun `preview pauses the main player and plays the selection without touching its queue or position`() = runTest {
        player.loadTrack("t1", 200_000)
        val vm = vm()
        vm.open(song)
        vm.nudgeStart(10_000)
        vm.togglePreview()
        assertEquals(1, player.pauses)
        assertEquals(0, player.otherCalls)
        val req = preview.played.single()
        assertEquals("track", req.kind)
        assertEquals("t1", req.id)
        assertEquals(10_000L, req.startMs)
        assertEquals(30_000L, req.endMs)
        runCurrent()
        assertEquals(PreviewState.Playing, vm.state.value.sheet!!.preview)
        vm.togglePreview()
        runCurrent()
        assertEquals(PreviewState.Idle, vm.state.value.sheet!!.preview)
    }

    @Test fun `a sermon is previewed as a book item`() = runTest {
        val vm = vm()
        vm.open(ShareTarget(ShareKind.Sermon, "m1", "Sermon", "Pastor", 3_000_000))
        vm.togglePreview()
        assertEquals("book", preview.played.single().kind)
    }

    @Test fun `changing the range stops a running preview`() = runTest {
        val vm = vm()
        vm.open(song)
        vm.togglePreview()
        val stops = preview.stops
        vm.nudgeEnd(1_000)
        assertTrue(preview.stops > stops)
    }

    @Test fun `closing the sheet stops the preview and the polling`() = runTest {
        repo.createResult = { share(state = ShareStates.PREPARING) }
        repo.gets = mutableListOf(share(state = ShareStates.PREPARING))
        val vm = vm()
        vm.open(song)
        vm.togglePreview()
        vm.createLink()
        runCurrent()
        assertEquals(SharePhase.Preparing, vm.state.value.sheet!!.phase)
        vm.closeSheet()
        val before = repo.getCalls
        advanceTimeBy(10_000)
        assertEquals(before, repo.getCalls)
        assertNull(vm.state.value.sheet)
        assertEquals(PreviewState.Idle, preview.flow.value)
    }

    @Test fun `create sends the kind id and range and shows a ready link`() = runTest {
        repo.createResult = { share(state = ShareStates.READY, start = 5_000, end = 35_000) }
        val vm = vm()
        vm.open(song)
        vm.nudgeStart(5_000)
        vm.createLink()
        runCurrent()
        assertEquals(listOf<Any>("track", "t1", 5_000L, 30_000L), repo.created.single())
        val sheet = vm.state.value.sheet!!
        assertEquals(SharePhase.Done, sheet.phase)
        assertEquals("https://sb.example.com/s/tok-s1", sheet.result!!.url)
    }

    @Test fun `a sermon is created as a sermon`() = runTest {
        repo.createResult = { share(kind = "sermon") }
        val vm = vm()
        vm.open(ShareTarget(ShareKind.Sermon, "m1", "Sermon", "Pastor", 3_000_000))
        vm.createLink()
        runCurrent()
        assertEquals("sermon", repo.created.single()[0])
    }

    @Test fun `a preparing clip is polled about once a second until it is ready`() = runTest {
        repo.createResult = { share(state = ShareStates.PREPARING) }
        repo.gets = mutableListOf(share(state = ShareStates.PREPARING), share(state = ShareStates.PREPARING), share(state = ShareStates.READY))
        val vm = vm()
        vm.open(song)
        vm.createLink()
        runCurrent()
        assertEquals(SharePhase.Preparing, vm.state.value.sheet!!.phase)
        advanceTimeBy(1_001)
        assertEquals(1, repo.getCalls)
        advanceTimeBy(1_000)
        assertEquals(2, repo.getCalls)
        assertEquals(SharePhase.Preparing, vm.state.value.sheet!!.phase)
        advanceTimeBy(1_000)
        assertEquals(3, repo.getCalls)
        assertEquals(SharePhase.Done, vm.state.value.sheet!!.phase)
        advanceTimeBy(5_000)
        assertEquals(3, repo.getCalls)
    }

    @Test fun `a clip that fails to build says why and can be tried again`() = runTest {
        repo.createResult = { share(state = ShareStates.PREPARING) }
        repo.gets = mutableListOf(share(state = ShareStates.FAILED, failure = "unsupported_audio"))
        val vm = vm()
        vm.open(song)
        vm.createLink()
        runCurrent()
        advanceTimeBy(1_001)
        val sheet = vm.state.value.sheet!!
        assertEquals(SharePhase.Failed, sheet.phase)
        assertEquals(ShareText.failure("unsupported_audio"), sheet.error)
        vm.tryAgain()
        assertEquals(SharePhase.Editing, vm.state.value.sheet!!.phase)
        assertNull(vm.state.value.sheet!!.error)
    }

    @Test fun `a failed state in the create answer is shown at once`() = runTest {
        repo.createResult = { share(state = ShareStates.FAILED, failure = "too_large") }
        val vm = vm()
        vm.open(song)
        vm.createLink()
        runCurrent()
        assertEquals(SharePhase.Failed, vm.state.value.sheet!!.phase)
        assertEquals(0, repo.getCalls)
    }

    @Test fun `polling gives up after a while but the link is shown with a note`() = runTest {
        repo.createResult = { share(state = ShareStates.PREPARING) }
        repo.gets = mutableListOf(share(state = ShareStates.PREPARING))
        val vm = vm()
        vm.open(song)
        vm.createLink()
        runCurrent()
        advanceTimeBy(6_000)
        val sheet = vm.state.value.sheet!!
        assertEquals(SharePhase.Done, sheet.phase)
        assertEquals(ShareText.StillPreparing, sheet.note)
        assertNotNull(sheet.result)
    }

    @Test fun `a server that cuts a book clip short is shown`() = runTest {
        repo.createResult = { share(kind = "book", state = ShareStates.READY, start = 540_000, end = 570_000) }
        val vm = vm()
        vm.open(book)
        vm.dragStart(540_000f)
        vm.dragEnd(600_000f)
        assertEquals(540_000L, vm.state.value.sheet!!.range.startMs)
        assertEquals(600_000L, vm.state.value.sheet!!.range.endMs)
        vm.createLink()
        runCurrent()
        val sheet = vm.state.value.sheet!!
        assertTrue(sheet.clamped)
        assertEquals(570_000L, sheet.result!!.endMs)
    }

    @Test fun `an unclamped result is not flagged`() = runTest {
        val vm = vm()
        vm.open(song)
        repo.createResult = { share(start = 0, end = 30_000) }
        vm.createLink()
        runCurrent()
        assertFalse(vm.state.value.sheet!!.clamped)
    }

    @Test fun `the cap error is shown in words and the sheet stays editable`() = runTest {
        repo.createError = ApiException(400, "invalid_range", "x", maxMs = 60_000, minMs = 5_000)
        val vm = vm()
        vm.open(song)
        vm.createLink()
        runCurrent()
        val sheet = vm.state.value.sheet!!
        assertEquals(SharePhase.Editing, sheet.phase)
        assertTrue(sheet.error!!.startsWith("Clips of songs can be up to 60 seconds."))
    }

    @Test fun `too many links and busy servers have their own words`() = runTest {
        val vm = vm()
        vm.open(song)
        repo.createError = ApiException(409, "too_many_shares", "x")
        vm.createLink()
        runCurrent()
        assertTrue(vm.state.value.sheet!!.error!!.contains("too many active links"))
        repo.createError = ApiException(503, "share_busy", "x", 5)
        vm.createLink()
        runCurrent()
        assertTrue(vm.state.value.sheet!!.error!!.contains("busy"))
    }

    @Test fun `offline it says so and does not call the server`() = runTest {
        val vm = vm()
        vm.open(song)
        network.flow.value = false
        runCurrent()
        assertTrue(vm.state.value.offline)
        vm.createLink()
        runCurrent()
        assertTrue(repo.created.isEmpty())
        assertEquals(ShareText.Offline, vm.state.value.sheet!!.error)
    }

    @Test fun `a connection lost during create is reported as offline`() = runTest {
        repo.createError = ApiException.network(java.io.IOException("x"))
        val vm = vm()
        vm.open(song)
        vm.createLink()
        runCurrent()
        assertEquals(ShareText.Offline, vm.state.value.sheet!!.error)
        assertEquals(SharePhase.Editing, vm.state.value.sheet!!.phase)
    }

    @Test fun `the range cannot be edited while a link is being made`() = runTest {
        repo.createResult = { share(state = ShareStates.PREPARING) }
        repo.gets = mutableListOf(share(state = ShareStates.PREPARING))
        val vm = vm()
        vm.open(song)
        vm.createLink()
        runCurrent()
        vm.nudgeStart(5_000)
        assertEquals(0L, vm.state.value.sheet!!.range.startMs)
    }

    @Test fun `opening from the player maps each kind`() = runTest {
        val vm = vm()
        player.loadTrack("t9", 180_000)
        vm.openLoaded(player.state.value)
        runCurrent()
        assertEquals(ShareKind.Track, vm.state.value.sheet!!.target.kind)
        assertEquals("t9", vm.state.value.sheet!!.target.id)
        assertTrue(vm.state.value.sheet!!.loadedInPlayer)

        player.loadEpisode("e1", 1_800_000)
        vm.openLoaded(player.state.value)
        runCurrent()
        assertEquals(ShareKind.Episode, vm.state.value.sheet!!.target.kind)

        player.loadBook("b2", 7_200_000)
        vm.openLoaded(player.state.value)
        runCurrent()
        assertEquals(ShareKind.Book, vm.state.value.sheet!!.target.kind)

        sermonIds = setOf("m1")
        player.loadBook("m1", 3_000_000)
        vm.openLoaded(player.state.value)
        runCurrent()
        assertEquals(ShareKind.Sermon, vm.state.value.sheet!!.target.kind)
    }

    @Test fun `opening from an empty player does nothing`() = runTest {
        val vm = vm()
        vm.openLoaded(player.state.value)
        runCurrent()
        assertNull(vm.state.value.sheet)
    }

    private val unknown = ShareTarget(ShareKind.Episode, "e1", "Ep", "Show", 0)

    @Test fun `an episode with no known length shows checking, then builds the picker from the length read`() = runTest {
        preview.length = 1_800_000
        preview.lengthGate = kotlinx.coroutines.CompletableDeferred()
        val vm = vm()
        vm.open(unknown)
        runCurrent()
        assertEquals(LengthState.Checking, vm.state.value.sheet!!.length)
        assertEquals("episode", preview.lengthAsked.single().kind)
        preview.lengthGate!!.complete(Unit)
        runCurrent()
        val sheet = vm.state.value.sheet!!
        assertEquals(LengthState.Known, sheet.length)
        assertEquals(1_800_000L, sheet.target.durationMs)
        assertEquals(60_000L, sheet.range.lengthMs)
        assertTrue(sheet.range.shareable)
    }

    @Test fun `a length read for the loaded episode starts at the player position`() = runTest {
        preview.length = 1_800_000
        player.loadEpisode("e1", 0)
        player.position = 300_000
        val vm = vm()
        vm.open(unknown)
        runCurrent()
        assertEquals(300_000L, vm.state.value.sheet!!.range.startMs)
    }

    @Test fun `a length that cannot be read says the episode cannot be clipped yet`() = runTest {
        preview.length = null
        val vm = vm()
        vm.open(unknown)
        runCurrent()
        assertEquals(LengthState.Unknown, vm.state.value.sheet!!.length)
        assertEquals("The length of this episode isn't known yet, so it can't be clipped", ShareText.UnknownLength)
    }

    @Test fun `closing while the length is being read drops the result`() = runTest {
        preview.length = 1_800_000
        preview.lengthGate = kotlinx.coroutines.CompletableDeferred()
        val vm = vm()
        vm.open(unknown)
        vm.closeSheet()
        preview.lengthGate!!.complete(Unit)
        runCurrent()
        assertNull(vm.state.value.sheet)
    }
}
