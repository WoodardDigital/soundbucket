package com.woodarddigital.soundbucket.books

import com.woodarddigital.soundbucket.core.data.PageInfo
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.database.dao.BookSort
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
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class BooksViewModelTest {
    private val me = FakeMe(snapshot())
    private val repo = FakeBooksRepository()
    private val prefs = FakeUiPrefs()
    private val network = FakeNetwork()

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After fun tearDown() = Dispatchers.resetMain()

    private fun kotlinx.coroutines.test.TestScope.vm(): BooksViewModel {
        val vm = BooksViewModel(me, repo, prefs, network, debounceMs = 250)
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.state.collect { } }
        return vm
    }

    @Test fun `cached rows show as content and page one loads without forcing`() = runTest {
        repo.list.value = listOf(book("b1", "Emma"))
        val vm = vm()
        assertEquals(BooksPhase.Content, vm.state.value.phase)
        assertEquals(false, repo.listRefreshes.first().second)
    }

    @Test fun `nothing cached and offline is an error with the network text`() = runTest {
        repo.listResult = RefreshResult.Offline
        val vm = vm()
        assertEquals(BooksPhase.Error, vm.state.value.phase)
        assertEquals(BOOKS_ERROR_NETWORK, vm.state.value.errorMessage)
    }

    @Test fun `nothing cached and a clean refresh is empty`() = runTest {
        assertEquals(BooksPhase.Empty, vm().state.value.phase)
    }

    @Test fun `offline with cached rows keeps them and shows a banner`() = runTest {
        repo.list.value = listOf(book("b1", "Emma"))
        repo.listResult = RefreshResult.Offline
        val vm = vm()
        assertEquals(BooksPhase.Content, vm.state.value.phase)
        assertEquals(BOOKS_BANNER_OFFLINE, vm.state.value.banner?.text)
    }

    @Test fun `search is debounced then applied to the query`() = runTest {
        repo.list.value = listOf(book("b1", "Emma"))
        val vm = vm()
        vm.setQuery("emm")
        assertNull(repo.observedQueries.lastOrNull()?.query)
        advanceTimeBy(300)
        assertEquals("emm", repo.observedQueries.last().query)
    }

    @Test fun `sort changes the query`() = runTest {
        repo.list.value = listOf(book("b1", "Emma"))
        val vm = vm()
        vm.setSort(BookSort.TITLE)
        assertEquals(BookSort.TITLE, repo.observedQueries.last().sort)
        assertEquals(BookSort.TITLE, vm.state.value.sort)
    }

    @Test fun `pull to refresh forces the list and me`() = runTest {
        repo.list.value = listOf(book("b1", "Emma"))
        val vm = vm()
        vm.refresh()
        assertEquals(true, repo.listRefreshes.last().second)
        assertEquals(true, me.refreshCalls.last())
        assertEquals(false, vm.state.value.refreshing)
    }

    @Test fun `load more asks the repository only when there is a next page`() = runTest {
        repo.list.value = listOf(book("b1", "Emma"))
        val vm = vm()
        vm.loadMore()
        assertEquals(0, repo.loadMores.size)
        repo.paging.value = PageInfo(total = 100, loaded = 1)
        vm.loadMore()
        assertEquals(1, repo.loadMores.size)
    }

    @Test fun `view mode is stored in prefs`() = runTest {
        val vm = vm()
        vm.setView(BooksView.SERIES)
        assertEquals(BooksView.SERIES, prefs.flow.value)
        assertEquals(BooksView.SERIES, vm.state.value.view)
    }

    @Test fun `a single book library hides the switcher`() = runTest {
        assertEquals(false, vm().state.value.showLibrarySwitcher)
        assertNotNull(me.flow.value)
    }

    // --- downloads (A3) ---

    @Test fun `the Downloaded chip is a local only query that never forces a refresh`() = runTest {
        repo.list.value = listOf(book("b1", "Emma"))
        val vm = vm()
        vm.setStatus(com.woodarddigital.soundbucket.core.database.dao.BookStatus.DOWNLOADED)
        assertEquals(com.woodarddigital.soundbucket.core.database.dao.BookStatus.DOWNLOADED, vm.state.value.status)
        assertEquals(com.woodarddigital.soundbucket.core.database.dao.BookStatus.DOWNLOADED, repo.observedQueries.last().status)
        assertEquals("Downloaded", com.woodarddigital.soundbucket.core.database.dao.BookStatus.DOWNLOADED.label)
    }

    @Test fun `offline the All chip lists downloaded books only but the chip stays on All`() = runTest {
        repo.list.value = listOf(book("b1", "Emma"))
        network.flow.value = false
        val vm = vm()
        assertEquals(com.woodarddigital.soundbucket.core.database.dao.BookStatus.ALL, vm.state.value.status)
        assertEquals(com.woodarddigital.soundbucket.core.database.dao.BookStatus.DOWNLOADED, repo.observedQueries.last().status)
        network.flow.value = true
        assertEquals(com.woodarddigital.soundbucket.core.database.dao.BookStatus.ALL, repo.observedQueries.last().status)
    }

    @Test fun `offline another status chip is kept as picked`() = runTest {
        network.flow.value = false
        val vm = vm()
        vm.setStatus(com.woodarddigital.soundbucket.core.database.dao.BookStatus.FINISHED)
        assertEquals(com.woodarddigital.soundbucket.core.database.dao.BookStatus.FINISHED, repo.observedQueries.last().status)
    }
}
