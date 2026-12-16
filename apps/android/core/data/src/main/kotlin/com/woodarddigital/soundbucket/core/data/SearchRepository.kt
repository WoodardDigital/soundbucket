package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.ErrorCodes
import com.woodarddigital.soundbucket.core.model.ItemsResponse
import com.woodarddigital.soundbucket.core.model.MusicSearchResponse
import com.woodarddigital.soundbucket.core.model.SermonsResponse
import com.woodarddigital.soundbucket.core.network.SermonsApi
import com.woodarddigital.soundbucket.core.model.PodcastSearchResponse
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.ItemsApi
import com.woodarddigital.soundbucket.core.network.MusicApi
import com.woodarddigital.soundbucket.core.network.PodcastsApi
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope

/** One section of a search (books, podcasts or music). */
sealed interface SearchSection<out T> {
    /** [stale] means the request failed and this is the last result for the term. */
    data class Found<T>(val value: T, val stale: Boolean = false) : SearchSection<T>

    /** Not searched: the user has no library of that kind, or the feature is off. */
    data object Unavailable : SearchSection<Nothing>

    data object Offline : SearchSection<Nothing>
    data class Failed(val code: String, val message: String) : SearchSection<Nothing>
}

data class SearchResults(
    val term: String,
    val books: SearchSection<ItemsResponse>,
    val podcasts: SearchSection<PodcastSearchResponse>,
    val music: SearchSection<MusicSearchResponse>,
    /** Sermons have their own group (docs/SERMONS.md); `books` never includes them. */
    val sermons: SearchSection<SermonsResponse> = SearchSection.Unavailable,
)

/**
 * Network-only search with a small in-memory per-term cache (nothing goes to Room), like the web: 20 terms per kind,
 * keyed by user id plus the trimmed lowercase term. A section that fails falls back to its cached copy.
 */
interface SearchRepository {
    /** What was last found for [term], or null when nothing is cached. Lets a screen paint instantly before searching. */
    suspend fun cached(term: String): SearchResults?

    /** Searches books, podcasts and music at once. Each section fails on its own; 400 `invalid_request` is "no results". */
    suspend fun search(term: String): SearchResults

    fun clearCache()
}

/** A bounded map: setting a term again moves it to the newest slot; the oldest is evicted past [max]. */
internal class TermCache<T>(private val max: Int = 20) {
    private val map = LinkedHashMap<String, T>()

    @Synchronized
    fun get(key: String): T? = map[key]

    @Synchronized
    fun set(key: String, value: T) {
        map.remove(key)
        map[key] = value
        while (map.size > max) map.remove(map.keys.first())
    }

    @Synchronized
    fun clear() = map.clear()

    @Synchronized
    fun size(): Int = map.size
}

@Singleton
class NetworkSearchRepository @Inject internal constructor(
    private val items: ItemsApi,
    private val podcasts: PodcastsApi,
    private val music: MusicApi,
    private val me: MeRepository,
    private val sermonsApi: SermonsApi,
) : SearchRepository {
    private val bookCache = TermCache<ItemsResponse>()
    private val podcastCache = TermCache<PodcastSearchResponse>()
    private val musicCache = TermCache<MusicSearchResponse>()
    private val sermonCache = TermCache<SermonsResponse>()

    private suspend fun key(term: String): String =
        (me.current().user?.id ?: "") + "\u0000" + term.trim().lowercase()

    override suspend fun cached(term: String): SearchResults? {
        val k = key(term)
        val b = bookCache.get(k)
        val p = podcastCache.get(k)
        val m = musicCache.get(k)
        val sm = sermonCache.get(k)
        if (b == null && p == null && m == null && sm == null) return null
        return SearchResults(
            term.trim(),
            b?.let { SearchSection.Found(it) } ?: SearchSection.Unavailable,
            p?.let { SearchSection.Found(it) } ?: SearchSection.Unavailable,
            m?.let { SearchSection.Found(it) } ?: SearchSection.Unavailable,
            sm?.let { SearchSection.Found(it) } ?: SearchSection.Unavailable,
        )
    }

    override suspend fun search(term: String): SearchResults = coroutineScope {
        val q = term.trim()
        val snapshot = me.current()
        val k = key(q)
        if (q.isEmpty()) {
            return@coroutineScope SearchResults(
                q,
                SearchSection.Found(ItemsResponse()),
                SearchSection.Unavailable,
                SearchSection.Unavailable,
            )
        }
        val books = async { section(bookCache, k, { ItemsResponse() }) { items.items(q = q, limit = BOOK_LIMIT, offset = 0) } }
        val pods = async {
            if (!snapshot.podcastsAvailable) SearchSection.Unavailable
            else section(podcastCache, k, { PodcastSearchResponse() }) { podcasts.search(q, SECTION_LIMIT) }
        }
        val mus = async {
            if (snapshot.musicLibraries.isEmpty()) SearchSection.Unavailable
            else section(musicCache, k, { MusicSearchResponse() }) { music.search(q, SECTION_LIMIT) }
        }
        val sermons = async {
            if (snapshot.sermonLibraries.isEmpty()) SearchSection.Unavailable
            else section(sermonCache, k, { SermonsResponse() }) { sermonsApi.sermons(q = q, limit = SECTION_LIMIT, offset = 0) }
        }
        SearchResults(q, books.await(), pods.await(), mus.await(), sermons.await())
    }

    override fun clearCache() {
        bookCache.clear()
        podcastCache.clear()
        musicCache.clear()
        sermonCache.clear()
    }

    private suspend fun <T> section(
        cache: TermCache<T>,
        key: String,
        empty: () -> T,
        call: suspend () -> T,
    ): SearchSection<T> = try {
        val value = call()
        cache.set(key, value)
        SearchSection.Found(value)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        val stale = cache.get(key)
        when {
            e is ApiException && e.code == ErrorCodes.INVALID_REQUEST -> SearchSection.Found(empty())
            stale != null -> SearchSection.Found(stale, stale = true)
            else -> when (val r = e.toRefreshResult()) {
                is RefreshResult.Offline -> SearchSection.Offline
                is RefreshResult.Error -> SearchSection.Failed(r.code, r.message)
                is RefreshResult.Ok -> SearchSection.Failed("unexpected", "unexpected")
            }
        }
    }

    private companion object {
        const val BOOK_LIMIT = 50
        const val SECTION_LIMIT = 6
    }
}
