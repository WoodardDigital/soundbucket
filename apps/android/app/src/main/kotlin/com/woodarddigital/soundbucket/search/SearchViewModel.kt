package com.woodarddigital.soundbucket.search

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.SearchRepository
import com.woodarddigital.soundbucket.core.data.SearchResults
import com.woodarddigital.soundbucket.core.data.SearchSection
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ArtistSummary
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.SermonSummary
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.PodcastSummary
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** What the body of the search screen shows. */
sealed interface SearchBody {
    /** An empty term. */
    data object Hint : SearchBody

    /** A term is being searched and nothing is on screen to show meanwhile. */
    data object Searching : SearchBody

    data class None(val term: String) : SearchBody

    data class Error(val message: String) : SearchBody

    /** At least one section has hits. Sections that are not searched (no library, offline) are empty. */
    data class Results(
        val books: List<ItemSummary>,
        val booksTotal: Int,
        val shows: List<PodcastSummary> = emptyList(),
        val episodes: List<EpisodeSummary> = emptyList(),
        val albums: List<AlbumSummary> = emptyList(),
        val artists: List<ArtistSummary> = emptyList(),
        val songs: List<TrackSummary> = emptyList(),
        val playlists: List<PlaylistSummary> = emptyList(),
        /** Their own group (never inside [books]); a tap opens Sermon detail. */
        val sermons: List<SermonSummary> = emptyList(),
    ) : SearchBody {
        val podcastCount: Int get() = shows.size + episodes.size
        val musicCount: Int get() = albums.size + artists.size + songs.size + playlists.size

        /** The Books header only shows when another section does too. */
        val showBooksHeader: Boolean get() = books.isNotEmpty() && (podcastCount > 0 || musicCount > 0 || sermons.isNotEmpty())
    }
}

data class SearchUiState(
    /** What is in the field right now. */
    val input: String = "",
    /** The term the results are for (the field after the 250 ms debounce). */
    val term: String = "",
    val hasMusicLibrary: Boolean = false,
    val body: SearchBody = SearchBody.Hint,
    /** Show "Can't find it? Request an album". */
    val canRequest: Boolean = false,
) {
    /** The field's accessibility label: music is searched too when the account has a music library. */
    val fieldLabel: String get() = if (hasMusicLibrary) "Search books and music" else "Search books"
}

/** How many books a search lists (no paging). */
const val SEARCH_BOOK_LIMIT = 50

/**
 * Picks what to show from the per-section results. Books drive errors (a failed books search is an alert even if
 * the other sections answered, as on the web); podcasts and music appear only when [showPodcasts] / [showMusic].
 */
fun searchBody(
    term: String,
    results: SearchResults?,
    searching: Boolean,
    showPodcasts: Boolean,
    showMusic: Boolean,
): SearchBody {
    if (term.isEmpty()) return SearchBody.Hint
    if (results == null) return if (searching) SearchBody.Searching else SearchBody.None(term)
    when (val b = results.books) {
        SearchSection.Offline -> return SearchBody.Error("Can't reach the server.")
        is SearchSection.Failed -> return SearchBody.Error("Couldn't search.")
        else -> Unit
    }
    val books = (results.books as? SearchSection.Found)?.value
    val pods = if (showPodcasts) (results.podcasts as? SearchSection.Found)?.value else null
    val music = if (showMusic) (results.music as? SearchSection.Found)?.value else null
    val body = SearchBody.Results(
        books = books?.items.orEmpty().take(SEARCH_BOOK_LIMIT),
        booksTotal = books?.total ?: 0,
        shows = pods?.podcasts.orEmpty(),
        episodes = pods?.episodes.orEmpty(),
        albums = music?.albums.orEmpty(),
        artists = music?.artists.orEmpty(),
        songs = music?.tracks.orEmpty(),
        playlists = music?.playlists.orEmpty(),
        sermons = (results.sermons as? SearchSection.Found)?.value?.items.orEmpty(),
    )
    if (body.books.isEmpty() && body.podcastCount == 0 && body.musicCount == 0 && body.sermons.isEmpty()) {
        return if (searching) SearchBody.Searching else SearchBody.None(term)
    }
    return body
}

/**
 * Search over books, podcasts and music. The route's `q` seeds the field; the term settles 250 ms after the last
 * keystroke (or at once on the keyboard's Search key) and is written back to the entry's saved state as `q`: no new
 * back-stack entry, and the same search is there after Back or a process restart.
 *
 * The repository's cache paints a term at once ([SearchRepository.cached]) while a fresh search runs. A search that
 * fails keeps the last results it had for that term (the repository's `stale` copy).
 */
@OptIn(FlowPreview::class, ExperimentalCoroutinesApi::class)
@HiltViewModel
class SearchViewModel @Inject constructor(
    private val savedState: SavedStateHandle,
    private val search: SearchRepository,
    me: MeRepository,
    network: NetworkMonitor,
) : ViewModel() {
    private val seed: String = savedState.get<String>("q").orEmpty()

    /** Opened without a term: the screen puts the cursor in the field. */
    val startedEmpty: Boolean = seed.isBlank()

    private val input = MutableStateFlow(seed)
    private val settled = MutableStateFlow(seed.trim())
    private val results = MutableStateFlow<SearchResults?>(null)
    private val searching = MutableStateFlow(false)

    init {
        viewModelScope.launch {
            input.debounce(DEBOUNCE_MS).map { it.trim() }.distinctUntilChanged().collect { settled.value = it }
        }
        viewModelScope.launch {
            settled.collectLatest { term ->
                savedState["q"] = term
                run(term)
            }
        }
    }

    private suspend fun run(term: String) {
        if (term.isEmpty()) {
            results.value = null
            searching.value = false
            return
        }
        // The last results for this term show at once; without any, the previous ones stay until the new arrive.
        search.cached(term)?.let { results.value = it }
        searching.value = true
        try {
            results.value = search.search(term)
        } finally {
            searching.value = false
        }
    }

    private val environment = combine(me.snapshot, network.online) { snap, online -> Environment(snap.podcastsAvailable, snap.musicLibraries.isNotEmpty(), snap.requestsAvailable, online) }
    private val flow = combine(input, settled, results, searching) { i, t, r, s -> Search(i, t, r, s) }

    val state: StateFlow<SearchUiState> = combine(flow, environment) { s, env ->
        SearchUiState(
            input = s.input,
            term = s.term,
            hasMusicLibrary = env.hasMusic,
            body = searchBody(s.term, s.results, s.searching, env.hasPodcasts && env.online, env.hasMusic && env.online),
            canRequest = env.requests && s.term.length >= 2 && env.online,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), SearchUiState(input = seed, term = seed.trim()))

    fun onInput(text: String) {
        input.value = text
    }

    /** The keyboard's Search key: settle now instead of waiting out the debounce. */
    fun submit() {
        settled.value = input.value.trim()
    }

    private data class Search(val input: String, val term: String, val results: SearchResults?, val searching: Boolean)
    private data class Environment(val hasPodcasts: Boolean, val hasMusic: Boolean, val requests: Boolean, val online: Boolean)

    companion object {
        const val DEBOUNCE_MS = 250L
    }
}
