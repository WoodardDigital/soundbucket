package com.woodarddigital.soundbucket.books

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SermonsViewModelTest {
    private val sermonLib = library("lib-sermons", "book", "Messages").copy(bookLayout = "sermons")
    private val bookLib = library("lib-books", "book", "Audiobooks")
    private val me = FakeMe(snapshot(libraries = listOf(bookLib, sermonLib)))
    private val repo = FakeBooksRepository()
    private val prefs = FakeUiPrefs()
    private val network = FakeNetwork()

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After fun tearDown() = Dispatchers.resetMain()

    private fun kotlinx.coroutines.test.TestScope.books(): BooksViewModel {
        val vm = BooksViewModel(me, repo, prefs, network, debounceMs = 250)
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.state.collect { } }
        return vm
    }

    private fun kotlinx.coroutines.test.TestScope.sermons(): SermonsViewModel {
        val vm = SermonsViewModel(me, repo, prefs, network, debounceMs = 250)
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.state.collect { } }
        return vm
    }

    @Test fun `books leaves the sermons library out of the switcher and the query`() = runTest {
        val vm = books()
        assertEquals(listOf("lib-books"), vm.state.value.libraries.map { it.id })
        val q = repo.listRefreshes.last().first
        assertNull(q.layout)
        assertEquals(setOf("lib-books"), q.libraryIds)
    }

    @Test fun `books is unfiltered when the account has no sermons library`() = runTest {
        me.flow.value = snapshot(libraries = listOf(bookLib))
        books()
        assertNull(repo.listRefreshes.last().first.libraryIds)
    }

    @Test fun `sermons asks for the sermons layout over the sermons libraries and loads whole`() = runTest {
        val vm = sermons()
        assertEquals(listOf("lib-sermons"), vm.state.value.libraries.map { it.id })
        val q = repo.listRefreshes.last().first
        assertEquals("sermons", q.layout)
        assertEquals(setOf("lib-sermons"), q.libraryIds)
        assertEquals(com.woodarddigital.soundbucket.core.data.BookListQuery.SERIES_PAGE_SIZE, q.pageSize)
        assertNull(q.libraryId)
    }
}
