package com.woodarddigital.soundbucket.podcasts

import androidx.lifecycle.SavedStateHandle
import com.woodarddigital.soundbucket.core.data.PageInfo
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.model.EpisodeDetail
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class PodcastDetailViewModelTest {
    @get:Rule val main = MainDispatcherTestRule()

    private val repo = FakePodcastsRepository()

    private fun TestScope.vm(): PodcastDetailViewModel {
        val vm = PodcastDetailViewModel(SavedStateHandle(mapOf("id" to "p1")), repo)
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.state.collect {} }
        return vm
    }

    private fun run(block: suspend TestScope.() -> Unit) = runTest(main.dispatcher) { block() }

    private fun TestScope.ready(vm: PodcastDetailViewModel) = vm.state.value as PodcastDetailUiState.Ready

    @Test fun opensWithTheShowAndTheFirstPageOfEpisodesNewestFirst() = run {
        repo.details.value = detail()
        repo.newestEpisodes.value = listOf(episode("e2"), episode("e1"))
        val vm = vm()
        vm.onShown()
        advanceUntilIdle()
        assertEquals(
            listOf("refreshPodcast(p1,force=false)", "refreshEpisodes(p1,newest=true,force=false)"),
            repo.calls.filter { it.startsWith("refreshPodcast(") || it.startsWith("refreshEpisodes") }.sorted().reversed(),
        )
        // The account's storage options are read too (TTL-aware), for the mode and remove choices.
        assertTrue("refreshPodcasts(force=false)" in repo.calls)
        val s = ready(vm)
        assertEquals("Field Notes", s.show.title)
        assertEquals(listOf("e2", "e1"), s.episodes.map { it.id })
        assertTrue(s.newestFirst)
        assertNull(s.banner)
    }

    @Test fun pullToRefreshForces() = run {
        repo.details.value = detail()
        val vm = vm()
        vm.onShown(); advanceUntilIdle()
        vm.onPullRefresh(); advanceUntilIdle()
        assertTrue("refreshPodcast(p1,force=true)" in repo.calls)
        assertTrue("refreshEpisodes(p1,newest=true,force=true)" in repo.calls)
    }

    @Test fun sortToggleRequeriesThroughTheRepository() = run {
        repo.details.value = detail()
        repo.newestEpisodes.value = listOf(episode("n1"))
        repo.oldestEpisodes.value = listOf(episode("o1"))
        val vm = vm()
        vm.onShown(); advanceUntilIdle()
        vm.setSort(false)
        advanceUntilIdle()
        assertTrue("refreshEpisodes(p1,newest=false,force=false)" in repo.calls)
        val s = ready(vm)
        assertEquals(false, s.newestFirst)
        assertEquals(listOf("o1"), s.episodes.map { it.id })
        // Same sort again: nothing more.
        val before = repo.calls.size
        vm.setSort(false); advanceUntilIdle()
        assertEquals(before, repo.calls.size)
    }

    @Test fun onlyTheLoadedPagesOfTheOrderAreShown() = run {
        repo.details.value = detail()
        repo.newestEpisodes.value = (1..5).map { episode("e$it") }
        repo.newestPaging.value = PageInfo(total = 9, loaded = 3)
        val vm = vm()
        vm.onShown(); advanceUntilIdle()
        assertEquals(3, ready(vm).episodes.size)
        assertTrue(ready(vm).hasMore)
    }

    @Test fun loadMoreOnlyWhenThereIsAnotherPage() = run {
        repo.details.value = detail()
        repo.newestPaging.value = PageInfo(total = 5, loaded = 5)
        val vm = vm()
        vm.onShown(); advanceUntilIdle()
        vm.loadMore(); advanceUntilIdle()
        assertEquals(emptyList<String>(), repo.callsOf("loadMoreEpisodes"))
        repo.newestPaging.value = PageInfo(total = 65, loaded = 30)
        vm.loadMore(); advanceUntilIdle()
        assertEquals(listOf("loadMoreEpisodes(p1,newest=true)"), repo.callsOf("loadMoreEpisodes"))
    }

    @Test fun notFoundIsNotAvailable() = run {
        repo.podcastResult = RefreshResult.Error("not_found", "gone", 404)
        val vm = vm()
        vm.onShown(); advanceUntilIdle()
        assertEquals(PodcastDetailUiState.NotAvailable("This podcast isn't available."), vm.state.value)
    }

    @Test fun otherErrorsOfAnUncachedShowAreRetryable() = run {
        repo.podcastResult = RefreshResult.Error("server_error", "boom", 500)
        val vm = vm()
        vm.onShown(); advanceUntilIdle()
        assertEquals(PodcastDetailUiState.Error("Couldn't load this podcast."), vm.state.value)
        repo.podcastResult = RefreshResult.Ok()
        repo.details.value = detail()
        vm.retry(); advanceUntilIdle()
        assertTrue("refreshPodcast(p1,force=true)" in repo.calls)
        assertTrue(vm.state.value is PodcastDetailUiState.Ready)
    }

    @Test fun offlineUncachedShowSaysYoureOffline() = run {
        repo.podcastResult = RefreshResult.Offline
        repo.episodesResult = RefreshResult.Offline
        val vm = vm()
        vm.onShown(); advanceUntilIdle()
        assertEquals(PodcastDetailUiState.OfflineUncached, vm.state.value)
    }

    @Test fun offlineCachedShowStillOpensFromRoomWithOnlyItsDownloadedEpisodes() = run {
        repo.details.value = detail()
        repo.newestEpisodes.value = listOf(episode("e1"), episode("e2"))
        repo.downloadedEpisodes.value = listOf(episode("e2"))
        repo.podcastResult = RefreshResult.Offline
        repo.episodesResult = RefreshResult.Offline
        val vm = vm()
        vm.onShown(); advanceUntilIdle()
        val s = ready(vm)
        assertEquals(DetailBanner.Offline, s.banner)
        // e1 is cached but not on the phone, so it cannot play offline and is not listed
        assertEquals(listOf("e2"), s.episodes.map { it.id })
    }

    @Test fun offlineWithNothingDownloadedListsNoEpisodes() = run {
        repo.details.value = detail()
        repo.newestEpisodes.value = listOf(episode("e1"))
        repo.podcastResult = RefreshResult.Offline
        repo.episodesResult = RefreshResult.Offline
        val vm = vm()
        vm.onShown(); advanceUntilIdle()
        assertEquals(0, ready(vm).episodes.size)
    }

    @Test fun downloadedEpisodesOfOtherShowsAreNotListed() = run {
        repo.details.value = detail()
        repo.downloadedEpisodes.value = listOf(episode("e9").copy(podcastId = "other"))
        repo.podcastResult = RefreshResult.Offline
        repo.episodesResult = RefreshResult.Offline
        val vm = vm()
        vm.onShown(); advanceUntilIdle()
        assertEquals(0, ready(vm).episodes.size)
    }

    @Test fun errorOnACachedShowKeepsItWithABanner() = run {
        repo.details.value = detail()
        repo.podcastResult = RefreshResult.Error("server_error", "boom", 500)
        val vm = vm()
        vm.onShown(); advanceUntilIdle()
        assertEquals(DetailBanner.Failed("Couldn't load this podcast."), ready(vm).banner)
    }

    @Test fun noEpisodesIsAnEmptyListNotASpinner() = run {
        repo.details.value = detail()
        val vm = vm()
        vm.onShown(); advanceUntilIdle()
        val s = ready(vm)
        assertTrue(s.episodes.isEmpty())
        assertEquals(EpisodesPhase.Loaded, s.episodesPhase)
    }

    // --- episode sheet ---

    @Test fun theSheetLoadsTheDescriptionThroughTheRepository() = run {
        repo.details.value = detail()
        val ep = episode("e1")
        repo.newestEpisodes.value = listOf(ep)
        val vm = vm()
        vm.onShown(); advanceUntilIdle()
        vm.openEpisode(ep)
        runCurrent()
        advanceUntilIdle()
        assertTrue("refreshEpisode(e1,force=false)" in repo.calls)
        val sheet = ready(vm).sheet
        assertNotNull(sheet)
        assertEquals(EpisodeSheetUi.Phase.Loaded, sheet!!.phase)
        assertNull(sheet.description) // no description cached: the screen says "No description."

        repo.episodeDetails.value = mapOf(
            "e1" to EpisodeDetail(id = "e1", podcastId = "p1", libraryId = "lib-p", title = "Episode e1", description = "Notes of the day"),
        )
        advanceUntilIdle()
        assertEquals("Notes of the day", ready(vm).sheet!!.description)

        vm.closeEpisode()
        advanceUntilIdle()
        assertNull(ready(vm).sheet)
    }

    @Test fun aFailedDescriptionReadIsMarkedFailed() = run {
        repo.details.value = detail()
        repo.episodeResult = RefreshResult.Offline
        val vm = vm()
        vm.onShown(); advanceUntilIdle()
        vm.openEpisode(episode("e1"))
        advanceUntilIdle()
        assertEquals(EpisodeSheetUi.Phase.Failed, ready(vm).sheet!!.phase)
    }
}
