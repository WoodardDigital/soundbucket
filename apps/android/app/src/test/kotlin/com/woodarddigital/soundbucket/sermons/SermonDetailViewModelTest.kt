package com.woodarddigital.soundbucket.sermons

import com.woodarddigital.soundbucket.books.BookDetailPhase
import com.woodarddigital.soundbucket.books.BookFailure
import com.woodarddigital.soundbucket.books.DetailRefresh
import com.woodarddigital.soundbucket.books.FakeNetwork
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
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SermonDetailViewModelTest {
    private val repo = FakeSermonsRepository()
    private val network = FakeNetwork()

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After fun tearDown() = Dispatchers.resetMain()

    private fun kotlinx.coroutines.test.TestScope.vm(): SermonDetailViewModel {
        val vm = SermonDetailViewModel("s1", repo, network, settleMs = 0)
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.state.collect { } }
        return vm
    }

    @Test fun `loads the cached sermon and refreshes on open`() = runTest {
        repo.detail.value = sermonDetail(sermon("s1"))
        val vm = vm()
        assertEquals(listOf("s1" to false), repo.detailRefreshes)
        assertEquals(BookDetailPhase.Content, vm.state.value.phase)
        assertEquals("Sermon s1", vm.state.value.data?.sermon?.title)
        vm.refresh()
        assertEquals("s1" to true, repo.detailRefreshes.last())
    }

    @Test fun `a sermon the server does not have is not found`() = runTest {
        repo.detailResult = RefreshResult.Error("not_found", "x", 404)
        assertEquals(BookFailure.NotFound, vm().state.value.failure)
    }

    @Test fun `offline with nothing cached says offline`() = runTest {
        repo.detailResult = RefreshResult.Offline
        val vm = vm()
        assertEquals(BookDetailPhase.Failure, vm.state.value.phase)
        assertEquals(BookFailure.Offline, vm.state.value.failure)
    }

    @Test fun `list data only and offline cannot show the sermon`() {
        val partial = sermonDetail(sermon("s1"), hasDetail = false)
        val (phase, failure) = sermonPhase(partial, DetailRefresh.Offline)
        assertEquals(BookDetailPhase.Failure, phase)
        assertEquals(BookFailure.Offline, failure)
    }

    @Test fun `mark played then unplayed asks the repository and tells the user`() = runTest {
        repo.detail.value = sermonDetail(sermon("s1"))
        val vm = vm()
        vm.togglePlayed()
        assertEquals("s1" to true, repo.playedCalls.last())
        assertEquals("Marked as played", vm.messages.first().text)
        repo.detail.value = sermonDetail(sermon("s1", progress = sermonProgress(2_520_000, played = true)))
        vm.togglePlayed()
        assertEquals("s1" to false, repo.playedCalls.last())
        assertEquals("Marked as unplayed", vm.messages.first().text)
    }

    @Test fun `a failed toggle says so`() = runTest {
        repo.detail.value = sermonDetail(sermon("s1"))
        repo.playedResult = RefreshResult.Error("server_error", "x", 400)
        val vm = vm()
        vm.togglePlayed()
        assertTrue(vm.messages.first().text.startsWith("Couldn't update"))
    }
}
