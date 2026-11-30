package com.woodarddigital.soundbucket.search

import androidx.lifecycle.SavedStateHandle
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.SearchRepository
import com.woodarddigital.soundbucket.core.data.SearchResults
import com.woodarddigital.soundbucket.core.data.SearchSection
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ArtistRef
import com.woodarddigital.soundbucket.core.model.ArtistSummary
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.ItemsResponse
import com.woodarddigital.soundbucket.core.model.MusicSearchResponse
import com.woodarddigital.soundbucket.core.model.PersonRef
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.PodcastSearchResponse
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.podcasts.FakeMe
import com.woodarddigital.soundbucket.podcasts.MainDispatcherTestRule
import com.woodarddigital.soundbucket.podcasts.episode
import com.woodarddigital.soundbucket.podcasts.musicLibrary
import com.woodarddigital.soundbucket.podcasts.podcastLibrary
import com.woodarddigital.soundbucket.podcasts.show
import com.woodarddigital.soundbucket.podcasts.snapshot
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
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

fun book(id: String, title: String = "Book $id", author: String = "Jane Austen") =
    ItemSummary(id = id, libraryId = "lib-b", title = title, authors = listOf(PersonRef("a-$id", author)))

fun album(id: String, title: String = "Album $id") =
    AlbumSummary(id = id, libraryId = "lib-m", title = title, albumArtist = ArtistRef("ar1", "The Band"))

fun track(id: String, title: String = "Song $id") =
    TrackSummary(
        id = id, albumId = "al1", albumTitle = "Album one", libraryId = "lib-m", title = title,
        artists = listOf(ArtistRef("ar1", "The Band")), albumArtist = ArtistRef("ar1", "The Band"), durationMs = 215_000,
    )

fun artist(id: String, name: String = "Artist $id") = ArtistSummary(id, "lib-m", name, albumCount = 2, trackCount = 14)

fun playlist(id: String, name: String = "Playlist $id") = PlaylistSummary(id, name, trackCount = 12)

fun results(
    term: String,
    books: SearchSection<ItemsResponse> = SearchSection.Found(ItemsResponse(listOf(book("b1")), 1)),
    podcasts: SearchSection<PodcastSearchResponse> = SearchSection.Unavailable,
    music: SearchSection<MusicSearchResponse> = SearchSection.Unavailable,
) = SearchResults(term, books, podcasts, music)

class FakeSearchRepository : SearchRepository {
    val cache = mutableMapOf<String, SearchResults>()
    val searched = mutableListOf<String>()
    var answer: (String) -> SearchResults = { results(it) }
    var gate: CompletableDeferred<Unit>? = null

    override suspend fun cached(term: String): SearchResults? = cache[term.trim().lowercase()]

    override suspend fun search(term: String): SearchResults {
        searched += term
        gate?.await()
        return answer(term).also { cache[term.trim().lowercase()] = it }
    }

    override fun clearCache() = cache.clear()
}

class FakeNetwork(online: Boolean = true) : NetworkMonitor {
    val flow = MutableStateFlow(online)
    override val online: Flow<Boolean> = flow
}

@OptIn(ExperimentalCoroutinesApi::class)
class SearchViewModelTest {
    @get:Rule val main = MainDispatcherTestRule()

    private val repo = FakeSearchRepository()
    private val me: FakeMe = FakeMe(snapshot(libraries = listOf(podcastLibrary(), musicLibrary())))
    private val network = FakeNetwork()
    private val saved = SavedStateHandle()

    private fun TestScope.vm(q: String? = null): SearchViewModel {
        if (q != null) saved["q"] = q
        val vm = SearchViewModel(saved, repo, me as MeRepository, network)
        backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) { vm.state.collect {} }
        return vm
    }

    private fun run(block: suspend TestScope.() -> Unit) = runTest(main.dispatcher) { block() }

    @Test fun emptyTermShowsTheHintAndSearchesNothing() = run {
        val vm = vm()
        advanceUntilIdle()
        assertEquals(SearchBody.Hint, vm.state.value.body)
        assertEquals(emptyList<String>(), repo.searched)
        assertTrue(vm.startedEmpty)
    }

    @Test fun routeArgSeedsTheFieldAndSearchesAtOnce() = run {
        val vm = vm("austen")
        runCurrent()
        assertEquals("austen", vm.state.value.input)
        assertEquals(listOf("austen"), repo.searched)
        assertEquals(false, vm.startedEmpty)
    }

    @Test fun typingIsDebouncedBy250ms() = run {
        val vm = vm()
        runCurrent()
        vm.onInput("a"); advanceTimeBy(100)
        vm.onInput("au"); advanceTimeBy(100)
        vm.onInput("aus"); advanceTimeBy(249); runCurrent()
        assertEquals(emptyList<String>(), repo.searched)
        advanceTimeBy(1); runCurrent()
        assertEquals(listOf("aus"), repo.searched)
        assertEquals("aus", vm.state.value.term)
    }

    @Test fun theSettledTermIsWrittenBackToTheEntry() = run {
        val vm = vm("start")
        runCurrent()
        assertEquals("start", saved.get<String>("q"))
        vm.onInput("  austen ")
        advanceTimeBy(250); runCurrent()
        assertEquals("austen", saved.get<String>("q")) // trimmed
        vm.onInput("")
        advanceTimeBy(250); runCurrent()
        assertEquals("", saved.get<String>("q")) // deleting the term removes it
        assertEquals(SearchBody.Hint, vm.state.value.body)
    }

    @Test fun theKeyboardSearchKeySettlesImmediately() = run {
        val vm = vm()
        runCurrent()
        vm.onInput("dune")
        vm.submit(); runCurrent()
        assertEquals(listOf("dune"), repo.searched)
    }

    @Test fun searchingShowsUntilTheAnswerArrives() = run {
        repo.gate = CompletableDeferred()
        val vm = vm("x")
        runCurrent()
        assertEquals(SearchBody.Searching, vm.state.value.body)
        repo.gate!!.complete(Unit)
        runCurrent()
        assertTrue(vm.state.value.body is SearchBody.Results)
    }

    @Test fun cachedResultsPaintInstantlyThenARefreshReplacesThem() = run {
        repo.cache["x"] = results("x", books = SearchSection.Found(ItemsResponse(listOf(book("old", "Old Book")), 1)))
        repo.gate = CompletableDeferred()
        repo.answer = { results(it, books = SearchSection.Found(ItemsResponse(listOf(book("new", "New Book")), 1))) }
        val vm = vm("x")
        runCurrent()
        val first = vm.state.value.body as SearchBody.Results
        assertEquals(listOf("Old Book"), first.books.map { it.title })
        repo.gate!!.complete(Unit)
        runCurrent()
        val second = vm.state.value.body as SearchBody.Results
        assertEquals(listOf("New Book"), second.books.map { it.title })
    }

    @Test fun aFailedRefreshKeepsTheStaleResultsTheRepositoryHands() = run {
        val stale = results("x", books = SearchSection.Found(ItemsResponse(listOf(book("b1", "Stale Book")), 1), stale = true))
        repo.answer = { stale }
        val vm = vm("x")
        runCurrent()
        assertEquals(listOf("Stale Book"), (vm.state.value.body as SearchBody.Results).books.map { it.title })
    }

    @Test fun newTermKeepsThePreviousResultsUntilTheNewOnesArrive() = run {
        val vm = vm("a")
        runCurrent()
        repo.gate = CompletableDeferred()
        vm.onInput("b"); advanceTimeBy(250); runCurrent()
        // Still the books of the first search: no flash of "Searching...".
        assertTrue(vm.state.value.body is SearchBody.Results)
    }

    @Test fun booksFailuresAreAlerts() = run {
        repo.answer = { results(it, books = SearchSection.Offline) }
        val vm = vm("x"); runCurrent()
        assertEquals(SearchBody.Error("Can't reach the server."), vm.state.value.body)
        repo.answer = { results(it, books = SearchSection.Failed("server_error", "boom")) }
        vm.onInput("y"); advanceTimeBy(250); runCurrent()
        assertEquals(SearchBody.Error("Couldn't search."), vm.state.value.body)
    }

    @Test fun noHitsAnywhereIsNoBooksMatch() = run {
        repo.answer = { results(it, books = SearchSection.Found(ItemsResponse())) }
        val vm = vm("zzz"); runCurrent()
        assertEquals(SearchBody.None("zzz"), vm.state.value.body)
    }

    // --- gating ---

    private val podHits = SearchSection.Found(PodcastSearchResponse(listOf(show("p1", "Field Notes", author = "Ada")), listOf(episode("e1"))))
    private val musicHits = SearchSection.Found(
        MusicSearchResponse(listOf(album("al1")), listOf(artist("ar1")), listOf(track("t1")), listOf(playlist("pl1"))),
    )

    @Test fun podcastAndMusicSectionsAppearWhenTheLibrariesExistAndOnline() = run {
        repo.answer = { results(it, podcasts = podHits, music = musicHits) }
        val vm = vm("x"); runCurrent()
        val body = vm.state.value.body as SearchBody.Results
        assertEquals(2, body.podcastCount)
        assertEquals(4, body.musicCount)
        assertTrue(body.showBooksHeader)
        assertTrue(vm.state.value.hasMusicLibrary)
        assertEquals("Search books and music", vm.state.value.fieldLabel)
    }

    @Test fun noPodcastLibraryHidesPodcasts() = run {
        me.flow.value = snapshot(libraries = listOf(musicLibrary()))
        repo.answer = { results(it, podcasts = podHits, music = musicHits) }
        val vm = vm("x"); runCurrent()
        val body = vm.state.value.body as SearchBody.Results
        assertEquals(0, body.podcastCount)
        assertEquals(4, body.musicCount)
    }

    @Test fun disabledPodcastsHidePodcasts() = run {
        me.flow.value = snapshot(libraries = listOf(podcastLibrary(), musicLibrary()), podcastsDisabled = true)
        repo.answer = { results(it, podcasts = podHits) }
        val vm = vm("x"); runCurrent()
        assertEquals(0, (vm.state.value.body as SearchBody.Results).podcastCount)
    }

    @Test fun noMusicLibraryHidesMusicAndKeepsTheBooksLabel() = run {
        me.flow.value = snapshot(libraries = listOf(podcastLibrary()))
        repo.answer = { results(it, podcasts = podHits, music = musicHits) }
        val vm = vm("x"); runCurrent()
        val body = vm.state.value.body as SearchBody.Results
        assertEquals(0, body.musicCount)
        assertEquals("Search books", vm.state.value.fieldLabel)
    }

    @Test fun offlineHidesPodcastsAndMusic() = run {
        network.flow.value = false
        repo.answer = { results(it, podcasts = podHits, music = musicHits) }
        val vm = vm("x"); runCurrent()
        val body = vm.state.value.body as SearchBody.Results
        assertEquals(0, body.podcastCount)
        assertEquals(0, body.musicCount)
        assertEquals(false, body.showBooksHeader)
    }

    @Test fun requestRowNeedsRequestsAvailableAnd2CharsAndOnline() = run {
        me.flow.value = snapshot(libraries = listOf(musicLibrary()), requests = true)
        val vm = vm("a"); runCurrent()
        assertEquals(false, vm.state.value.canRequest)
        vm.onInput("ab"); advanceTimeBy(250); runCurrent()
        assertEquals(true, vm.state.value.canRequest)
        network.flow.value = false; runCurrent()
        assertEquals(false, vm.state.value.canRequest)
        network.flow.value = true
        me.flow.value = snapshot(libraries = listOf(musicLibrary()), requests = false); runCurrent()
        assertEquals(false, vm.state.value.canRequest)
    }

    @Test fun booksAreCappedAt50() = run {
        val many = (1..80).map { book("b$it") }
        repo.answer = { results(it, books = SearchSection.Found(ItemsResponse(many, 80))) }
        val vm = vm("x"); runCurrent()
        val body = vm.state.value.body as SearchBody.Results
        assertEquals(50, body.books.size)
        assertEquals(80, body.booksTotal)
    }

    @Test fun searchBodyIsPureAndCoversEveryBranch() {
        assertEquals(SearchBody.Hint, searchBody("", null, false, true, true))
        assertEquals(SearchBody.Searching, searchBody("x", null, true, true, true))
        assertEquals(SearchBody.None("x"), searchBody("x", null, false, true, true))
        // Books only, other sections not searched: no header.
        val only = searchBody("x", results("x"), false, true, true) as SearchBody.Results
        assertEquals(false, only.showBooksHeader)
        // Podcasts-only hit with no books.
        val podsOnly = searchBody("x", results("x", books = SearchSection.Found(ItemsResponse()), podcasts = podHits), false, true, true)
        assertTrue(podsOnly is SearchBody.Results && podsOnly.books.isEmpty() && podsOnly.podcastCount == 2)
    }
}
