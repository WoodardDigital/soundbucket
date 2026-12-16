package com.woodarddigital.soundbucket.sermons

import com.woodarddigital.soundbucket.books.FakeNetwork
import com.woodarddigital.soundbucket.core.data.PageInfo
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.database.dao.SermonStatus
import com.woodarddigital.soundbucket.core.model.PreacherFacet
import com.woodarddigital.soundbucket.core.model.SermonFacets
import com.woodarddigital.soundbucket.core.model.SermonSeriesFacet
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SermonsViewModelTest {
    private val repo = FakeSermonsRepository()
    private val network = FakeNetwork()

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After fun tearDown() = Dispatchers.resetMain()

    private fun kotlinx.coroutines.test.TestScope.vm(): SermonsViewModel {
        val vm = SermonsViewModel(repo, network, debounceMs = 250)
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.state.collect { } }
        return vm
    }

    @Test fun `opens on everything newest first and loads page one`() = runTest {
        repo.list.value = listOf(sermon("a"), sermon("b"))
        val vm = vm()
        val q = repo.listRefreshes.last().first
        assertEquals(SermonStatus.ALL, q.status)
        assertNull(q.preacherId)
        assertNull(q.query)
        assertEquals(SermonsPhase.Content, vm.state.value.phase)
        assertEquals(listOf("a", "b"), vm.state.value.sermons.map { it.id })
    }

    @Test fun `chips come from the facets and picking a preacher re-scopes the series and the query`() = runTest {
        repo.facets.value = SermonFacets(
            listOf(PreacherFacet("p1", "Pastor Example", 4)),
            listOf(SermonSeriesFacet("s1", "Romans", "p1", 2)),
        )
        repo.list.value = listOf(sermon("a"))
        val vm = vm()
        assertEquals(listOf("p1"), vm.state.value.preachers.map { it.id })
        vm.pickSeries("s1")
        assertEquals("s1", repo.listRefreshes.last().first.seriesId)
        vm.pickPreacher("p1")
        // A new preacher clears the series (it may not belong to them) and asks for that preacher's series chips.
        assertNull(vm.state.value.seriesId)
        assertEquals("p1", repo.listRefreshes.last().first.preacherId)
        assertNull(repo.listRefreshes.last().first.seriesId)
        assertEquals("p1", repo.facetScopes.last())
        vm.pickPreacher(null)
        assertNull(repo.listRefreshes.last().first.preacherId)
    }

    @Test fun `the status chips and the search box change the query`() = runTest {
        repo.list.value = listOf(sermon("a"))
        val vm = vm()
        vm.setStatus(SermonStatus.IN_PROGRESS)
        assertEquals(SermonStatus.IN_PROGRESS, repo.listRefreshes.last().first.status)
        vm.setQuery("grace")
        assertEquals("grace", vm.state.value.query)
        // The term settles after the debounce.
        assertNull(repo.listRefreshes.last().first.query)
        testScheduler.advanceTimeBy(300)
        assertEquals("grace", repo.listRefreshes.last().first.query)
    }

    @Test fun `offline all means downloaded`() = runTest {
        repo.list.value = listOf(sermon("a"))
        val vm = vm()
        network.flow.value = false
        assertEquals(SermonStatus.DOWNLOADED, repo.observedQueries.last().status)
        assertTrue(vm.state.value.offline)
        vm.setStatus(SermonStatus.PLAYED)
        assertEquals(SermonStatus.PLAYED, repo.observedQueries.last().status)
        network.flow.value = true
        vm.setStatus(SermonStatus.ALL)
        assertEquals(SermonStatus.ALL, repo.observedQueries.last().status)
    }

    @Test fun `nothing cached and a failing server is an error, cached rows keep a banner`() = runTest {
        repo.listResult = RefreshResult.Error("server_error", "x", 500)
        val vm = vm()
        assertEquals(SermonsPhase.Error, vm.state.value.phase)
        assertEquals(SERMONS_ERROR_OTHER, vm.state.value.errorMessage)
        repo.list.value = listOf(sermon("a"))
        assertEquals(SermonsPhase.Content, vm.state.value.phase)
        vm.refresh()
        assertEquals(SERMONS_BANNER_ERROR, vm.state.value.banner?.text)
    }

    @Test fun `an empty answer is the empty state and pull to refresh forces`() = runTest {
        val vm = vm()
        assertEquals(SermonsPhase.Empty, vm.state.value.phase)
        vm.refresh()
        assertTrue(repo.listRefreshes.last().second)
    }

    @Test fun `load more asks for the next page only while there is one`() = runTest {
        repo.list.value = listOf(sermon("a"))
        val vm = vm()
        vm.loadMore()
        assertTrue(repo.loadMores.isEmpty())
        repo.paging.value = PageInfo(total = 120, loaded = 50)
        vm.loadMore()
        assertEquals(1, repo.loadMores.size)
    }
}
