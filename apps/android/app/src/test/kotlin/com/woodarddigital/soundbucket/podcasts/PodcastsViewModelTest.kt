package com.woodarddigital.soundbucket.podcasts

import com.woodarddigital.soundbucket.core.data.PageInfo
import com.woodarddigital.soundbucket.core.data.PodcastList
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.model.PodcastCapabilities
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class PodcastsViewModelTest {
    @get:Rule val main = MainDispatcherTestRule()

    private val repo = FakePodcastsRepository()
    private val me = FakeMe()

    private fun TestScope.vm(): PodcastsViewModel {
        val vm = PodcastsViewModel(repo, me)
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.state.collect {} }
        return vm
    }

    private fun withShows(vararg shows: com.woodarddigital.soundbucket.core.model.PodcastSummary) {
        repo.list.value = PodcastList(shows.filter { it.followed }, shows.filterNot { it.followed }, PodcastCapabilities(enabled = true))
    }

    private fun run(block: suspend TestScope.() -> Unit) = runTest(main.dispatcher) { block() }

    @Test fun refreshesOnOpenWithoutForce() = run {
        val vm = vm()
        vm.onShown()
        advanceUntilIdle()
        assertEquals(1, me.refreshes)
        assertEquals(listOf("refreshPodcasts(force=false)"), repo.callsOf("refreshPodcasts"))
        assertEquals(listOf("refreshLatest(force=false)"), repo.callsOf("refreshLatest"))
    }

    @Test fun pullToRefreshForces() = run {
        val vm = vm()
        vm.onShown()
        advanceUntilIdle()
        vm.onPullRefresh()
        advanceUntilIdle()
        assertTrue("refreshPodcasts(force=true)" in repo.calls)
        assertTrue("refreshLatest(force=true)" in repo.calls)
    }

    @Test fun loadingOnlyWhenNothingIsCached() = run {
        repo.podcastsGate = CompletableDeferred()
        val vm = vm()
        vm.onShown()
        runCurrent()
        assertEquals(PodcastsUiState.Loading, vm.state.value)
        repo.podcastsGate!!.complete(Unit)
        advanceUntilIdle()
        // Loaded and empty: the empty list, not a spinner.
        val s = vm.state.value as PodcastsUiState.Ready
        assertTrue(s.isEmpty)
    }

    @Test fun cachedDataShowsWhileTheRefreshRuns() = run {
        withShows(show("p1"))
        repo.podcastsGate = CompletableDeferred()
        val vm = vm()
        vm.onShown()
        runCurrent()
        val s = vm.state.value as PodcastsUiState.Ready
        assertEquals(listOf("p1"), s.followed.map { it.id })
    }

    @Test fun splitsFollowedAndOthersAndExposesLatest() = run {
        withShows(show("p1"), show("p2", followed = false))
        repo.latest.value = listOf(episode("e1"), episode("e2"))
        repo.latestPaging.value = PageInfo(total = 60, loaded = 30)
        val vm = vm()
        vm.onShown()
        advanceUntilIdle()
        val s = vm.state.value as PodcastsUiState.Ready
        assertEquals(listOf("p1"), s.followed.map { it.id })
        assertEquals(listOf("p2"), s.others.map { it.id })
        assertEquals(2, s.latest.size)
        assertTrue(s.hasMoreLatest)
        assertEquals(null, s.banner)
    }

    @Test fun offlineKeepsCachedDataAndShowsABanner() = run {
        withShows(show("p1"))
        repo.podcastsResult = RefreshResult.Offline
        val vm = vm()
        vm.onShown()
        advanceUntilIdle()
        val s = vm.state.value as PodcastsUiState.Ready
        assertEquals(PodcastsBanner.Offline, s.banner)
        assertEquals(1, s.followed.size)
    }

    @Test fun errorKeepsCachedDataAndShowsABanner() = run {
        withShows(show("p1"))
        repo.latestResult = RefreshResult.Error("server_error", "boom", 500)
        val vm = vm()
        vm.onShown()
        advanceUntilIdle()
        val s = vm.state.value as PodcastsUiState.Ready
        assertEquals(PodcastsBanner.Failed("Couldn't load podcasts."), s.banner)
        assertEquals(1, s.followed.size)
    }

    @Test fun errorWithoutCacheIsAnErrorStateAndTryAgainForces() = run {
        repo.podcastsResult = RefreshResult.Error("server_error", "boom", 500)
        val vm = vm()
        vm.onShown()
        advanceUntilIdle()
        assertEquals(PodcastsUiState.Error("Couldn't load podcasts."), vm.state.value)
        repo.podcastsResult = RefreshResult.Ok()
        vm.retry()
        advanceUntilIdle()
        assertTrue("refreshPodcasts(force=true)" in repo.calls)
        assertTrue(vm.state.value is PodcastsUiState.Ready)
    }

    @Test fun offlineWithoutCacheIsAnOfflineError() = run {
        repo.podcastsResult = RefreshResult.Offline
        val vm = vm()
        vm.onShown()
        advanceUntilIdle()
        assertEquals(PodcastsUiState.Error("You're offline."), vm.state.value)
    }

    @Test fun noPodcastLibraryIsUnavailableNotACrash() = run {
        me.flow.value = snapshot(libraries = emptyList(), admin = false)
        val vm = vm()
        vm.onShown()
        advanceUntilIdle()
        assertEquals(PodcastsUiState.Unavailable(isAdmin = false, hasLibrary = false), vm.state.value)
    }

    @Test fun adminWithoutALibraryIsToldToCreateOne() = run {
        me.flow.value = snapshot(libraries = emptyList(), admin = true)
        val vm = vm()
        vm.onShown()
        advanceUntilIdle()
        assertEquals(PodcastsUiState.Unavailable(isAdmin = true, hasLibrary = false), vm.state.value)
    }

    @Test fun podcastsDisabledFlagMakesItUnavailable() = run {
        me.flow.value = snapshot(podcastsDisabled = true)
        val vm = vm()
        vm.onShown()
        advanceUntilIdle()
        assertEquals(PodcastsUiState.Unavailable(isAdmin = false, hasLibrary = true), vm.state.value)
    }

    @Test fun a503PodcastsDisabledAnswerIsUnavailable() = run {
        repo.podcastsResult = RefreshResult.Error("podcasts_disabled", "off", 503)
        val vm = vm()
        vm.onShown()
        advanceUntilIdle()
        assertTrue(vm.state.value is PodcastsUiState.Unavailable)
    }

    @Test fun anAccountThatIsNotLoadedYetIsNotUnavailable() = run {
        me.flow.value = com.woodarddigital.soundbucket.core.data.MeSnapshot() // before the first GET /api/me
        repo.podcastsGate = CompletableDeferred()
        val vm = vm()
        vm.onShown()
        runCurrent()
        assertEquals(PodcastsUiState.Loading, vm.state.value)
    }

    // --- paging ---

    @Test fun loadMoreAsksForTheNextPageOnlyWhenThereIsOne() = run {
        withShows(show("p1"))
        repo.latest.value = listOf(episode("e1"))
        repo.latestPaging.value = PageInfo(total = 1, loaded = 1)
        val vm = vm()
        vm.onShown()
        advanceUntilIdle()
        vm.loadMoreLatest()
        advanceUntilIdle()
        assertEquals(emptyList<String>(), repo.callsOf("loadMoreLatest"))

        repo.latestPaging.value = PageInfo(total = 61, loaded = 30)
        vm.loadMoreLatest()
        advanceUntilIdle()
        assertEquals(listOf("loadMoreLatest"), repo.callsOf("loadMoreLatest"))
    }

    // --- cover retries ---

    @Test fun coverRetriesRunAt3_6_12_24SecondsThenStop() = run {
        withShows(show("p1", cover = null))
        val vm = vm()
        vm.onShown()
        runCurrent()
        assertEquals(1, repo.podcastsRefreshes) // the load itself
        advanceTimeBy(2_999); runCurrent()
        assertEquals(1, repo.podcastsRefreshes)
        advanceTimeBy(1); runCurrent()
        assertEquals(2, repo.podcastsRefreshes) // at 3 s
        advanceTimeBy(6_000); runCurrent()
        assertEquals(3, repo.podcastsRefreshes) // 6 s later
        advanceTimeBy(12_000); runCurrent()
        assertEquals(4, repo.podcastsRefreshes)
        advanceTimeBy(24_000); runCurrent()
        assertEquals(5, repo.podcastsRefreshes)
        // Bounded: nothing more, however long we wait.
        advanceTimeBy(10 * 60_000); runCurrent()
        assertEquals(5, repo.podcastsRefreshes)
        // The retries re-read with force, so the TTL does not swallow them.
        assertEquals(4, repo.callsOf("refreshPodcasts(force=true)").size)
    }

    @Test fun coverRetriesStopOnceEveryShowHasACover() = run {
        withShows(show("p1", cover = null))
        repo.onRefreshPodcasts = { n -> if (n == 2) withShows(show("p1", cover = "hash")) }
        val vm = vm()
        vm.onShown()
        runCurrent()
        advanceTimeBy(3_000); runCurrent()
        assertEquals(2, repo.podcastsRefreshes) // the cover arrived on this read
        advanceTimeBy(60_000); runCurrent()
        assertEquals(2, repo.podcastsRefreshes)
    }

    @Test fun noRetriesWhenAllCoversArePresent() = run {
        withShows(show("p1"), show("p2", followed = false))
        val vm = vm()
        vm.onShown()
        advanceTimeBy(60_000); runCurrent()
        assertEquals(1, repo.podcastsRefreshes)
    }

    @Test fun leavingTheScreenCancelsTheRetries() = run {
        withShows(show("p1", cover = null))
        val vm = vm()
        vm.onShown()
        runCurrent()
        advanceTimeBy(3_000); runCurrent()
        assertEquals(2, repo.podcastsRefreshes)
        vm.onHidden()
        advanceTimeBy(10 * 60_000); runCurrent()
        assertEquals(2, repo.podcastsRefreshes)
    }

    @Test fun aUserStartedLoadStartsTheRetriesOver() = run {
        withShows(show("p1", cover = null))
        val vm = vm()
        vm.onShown()
        runCurrent()
        advanceTimeBy(3_000 + 6_000 + 12_000 + 24_000); runCurrent()
        assertEquals(5, repo.podcastsRefreshes)
        vm.onPullRefresh() // user-started: the counter resets
        runCurrent()
        assertEquals(6, repo.podcastsRefreshes)
        advanceTimeBy(3_000); runCurrent()
        assertEquals(7, repo.podcastsRefreshes)
    }

    @Test fun retriesStopWhenOffline() = run {
        withShows(show("p1", cover = null))
        val vm = vm()
        vm.onShown()
        runCurrent()
        repo.podcastsResult = RefreshResult.Offline
        advanceTimeBy(3_000); runCurrent()
        assertEquals(2, repo.podcastsRefreshes)
        advanceTimeBy(60_000); runCurrent()
        assertEquals(2, repo.podcastsRefreshes)
    }
}
