package com.woodarddigital.soundbucket.books

import com.woodarddigital.soundbucket.core.data.BookDetail
import com.woodarddigital.soundbucket.core.data.RefreshResult
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class BookDetailViewModelTest {
    private val repo = FakeBooksRepository()
    private val outbox = FakeOutbox()
    private val network = FakeNetwork()

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After fun tearDown() = Dispatchers.resetMain()

    private fun kotlinx.coroutines.test.TestScope.vm(): BookDetailViewModel {
        val vm = BookDetailViewModel("b1", repo, outbox, network) { 1_700_000_000_000 }
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.state.collect { } }
        return vm
    }

    @Test fun `cached detail is content and the open refresh does not force`() = runTest {
        repo.detail.value = BookDetail(bookDetail(), true)
        val vm = vm()
        assertEquals(BookDetailPhase.Content, vm.state.value.phase)
        assertEquals("b1" to false, repo.detailRefreshes.first())
    }

    @Test fun `offline with nothing cached is the offline failure`() = runTest {
        repo.detailResult = RefreshResult.Offline
        val vm = vm()
        assertEquals(BookFailure.Offline, vm.state.value.failure)
    }

    @Test fun `404 is not found`() = runTest {
        repo.detailResult = RefreshResult.Error("not_found", "gone", 404)
        assertEquals(BookFailure.NotFound, vm().state.value.failure)
    }

    @Test fun `list-only cache while offline is a failure, not an empty detail`() = runTest {
        repo.detail.value = BookDetail(bookDetail(), false)
        repo.detailResult = RefreshResult.Offline
        assertEquals(BookDetailPhase.Failure, vm().state.value.phase)
    }

    @Test fun `offline with full cache shows a banner`() = runTest {
        repo.detail.value = BookDetail(bookDetail(), true)
        repo.detailResult = RefreshResult.Offline
        assertEquals(BOOK_BANNER_OFFLINE, vm().state.value.banner?.text)
    }

    @Test fun `pull to refresh forces`() = runTest {
        repo.detail.value = BookDetail(bookDetail(), true)
        val vm = vm()
        vm.refresh()
        assertEquals("b1" to true, repo.detailRefreshes.last())
    }

    @Test fun `mark as not started writes position 0, unfinished, through the outbox`() = runTest {
        repo.detail.value = BookDetail(bookDetail(progress = progress(1_000)), true)
        val player = com.woodarddigital.soundbucket.player.RecordingPlayerClient()
        val vm = BookDetailViewModel("b1", repo, outbox, network, player, 0) { 1_700_000_000_000 }
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.state.collect { } }
        vm.markNotStarted()
        val w = outbox.progress.single()
        assertEquals(0L, w.positionMs)
        assertEquals(false, w.isFinished)
        assertEquals("Marked as not started", vm.messages.first().text)
        // Not the loaded book: the player is left alone.
        assertEquals(emptyList<String>(), player.calls)
    }

    @Test fun `mark as not started pauses and rewinds the loaded book before the write`() = runTest {
        repo.detail.value = BookDetail(bookDetail(progress = progress(1_000)), true)
        val order = mutableListOf<String>()
        val player = object : com.woodarddigital.soundbucket.player.RecordingPlayerClient() {
            override val state = kotlinx.coroutines.flow.MutableStateFlow(com.woodarddigital.soundbucket.core.player.PlayerState(bookId = "b1"))
            override fun pause() { order += "pause" }
            override fun seekTo(positionMs: Long) { order += "seekTo:$positionMs" }
        }
        val vm = BookDetailViewModel("b1", repo, outbox, network, player, 0) { 1_700_000_000_000 }
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.state.collect { } }
        vm.markNotStarted()
        vm.messages.first()
        assertEquals(listOf("pause", "seekTo:0"), order)
        assertEquals(0L, outbox.progress.single().positionMs)
    }

    @Test fun `mark finished writes progress at the end through the outbox`() = runTest {
        repo.detail.value = BookDetail(bookDetail(progress = progress(1_000)), true)
        val vm = vm()
        vm.toggleFinished()
        val w = outbox.progress.single()
        assertEquals(true, w.isFinished)
        assertEquals(41_700_000L, w.positionMs)
        assertEquals("Marked as finished", vm.messages.first().text)
    }

    @Test fun `mark unfinished resets to the start`() = runTest {
        repo.detail.value = BookDetail(bookDetail(progress = progress(41_700_000, finished = true)), true)
        val vm = vm()
        vm.toggleFinished()
        assertEquals(false, outbox.progress.single().isFinished)
        assertEquals(0L, outbox.progress.single().positionMs)
    }

    @Test fun `delete bookmark enqueues and offers undo, undo restores the same id`() = runTest {
        val b = bookmark("m1", 5_000, "x")
        repo.detail.value = BookDetail(bookDetail(bookmarks = listOf(b)), true)
        val vm = vm()
        vm.deleteBookmark(b)
        assertEquals(listOf("m1"), outbox.bookmarkDeletes)
        val msg = vm.messages.first()
        assertNotNull(msg.undo)
        vm.undoDelete(msg.undo!!)
        assertEquals("m1", outbox.bookmarkUpserts.single().id)
    }

    @Test fun `tab and description toggles`() = runTest {
        repo.detail.value = BookDetail(bookDetail(), true)
        val vm = vm()
        vm.selectTab(BookTab.Bookmarks)
        vm.toggleDescription()
        assertEquals(BookTab.Bookmarks, vm.state.value.tab)
        assertEquals(true, vm.state.value.descriptionExpanded)
    }
}
