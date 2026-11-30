package com.woodarddigital.soundbucket.home

import com.woodarddigital.soundbucket.core.data.HomeData
import com.woodarddigital.soundbucket.core.data.HomeLayoutRepository
import com.woodarddigital.soundbucket.core.data.isPinned
import com.woodarddigital.soundbucket.core.model.HomeCard
import com.woodarddigital.soundbucket.core.model.HomeCardProgress
import com.woodarddigital.soundbucket.core.model.HomeKinds
import com.woodarddigital.soundbucket.core.model.HomeLayout
import com.woodarddigital.soundbucket.core.model.HomeLayoutResponse
import com.woodarddigital.soundbucket.core.model.HomeResolvedRow
import com.woodarddigital.soundbucket.core.model.HomeRow
import com.woodarddigital.soundbucket.core.model.HomeView
import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.core.network.ApiException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/** A [HomeLayoutRepository] over an in-memory "server". [failure] makes the next calls throw. */
class FakeHomeLayoutRepository(initial: HomeLayout = HomeLayout.default(), isDefault: Boolean = true) : HomeLayoutRepository {
    private val state = MutableStateFlow<HomeLayoutResponse?>(null)
    override val layout: StateFlow<HomeLayoutResponse?> = state

    var server = HomeLayoutResponse(initial, isDefault)
    var failure: Throwable? = null
    val calls = mutableListOf<String>()
    val saved = mutableListOf<HomeLayout>()

    private fun answer(): HomeLayoutResponse {
        failure?.let { throw it }
        return server.also { state.value = it }
    }

    override suspend fun load(force: Boolean): HomeLayoutResponse {
        calls += "load:$force"
        state.value?.takeIf { !force }?.let { return it }
        return answer()
    }

    override suspend fun save(layout: HomeLayout): HomeLayoutResponse {
        calls += "save"
        failure?.let { throw it }
        saved += layout
        server = HomeLayoutResponse(layout, isDefault = false, updatedAt = 1)
        return answer()
    }

    override suspend fun reset(): HomeLayoutResponse {
        calls += "reset"
        failure?.let { throw it }
        server = HomeLayoutResponse(HomeLayout.default(), isDefault = true)
        return answer()
    }

    override suspend fun pin(pin: Pin, rowId: String?): HomeLayoutResponse {
        calls += "pin:${pin.key}:$rowId"
        failure?.let { throw it }
        val l = server.layout
        val target = rowId ?: l.rows.firstOrNull { it.kind == HomeKinds.PINNED }?.id
        server = server.copy(
            layout = if (target == null) {
                l.copy(rows = listOf(HomeRow("pinned", HomeKinds.PINNED, pins = listOf(pin))) + l.rows)
            } else {
                l.copy(rows = l.rows.map { if (it.id == target) it.copy(pins = it.pins.orEmpty() + pin) else it })
            },
            isDefault = false,
        )
        return answer()
    }

    override suspend fun unpin(pin: Pin, rowId: String?): HomeLayoutResponse {
        calls += "unpin:${pin.key}:$rowId"
        failure?.let { throw it }
        server = server.copy(
            layout = server.layout.copy(rows = server.layout.rows.map { r -> r.copy(pins = r.pins?.filterNot { it.key == pin.key }) }),
        )
        return answer()
    }

    companion object {
        fun apiError(code: String, status: Int = 409) = ApiException(status, code, code)
        fun offline() = ApiException.network(java.io.IOException("offline"))
    }
}

/** [HomePins] over a [FakeHomeLayoutRepository]: what the real one does, minus the snackbar (it lands in [said]). */
class FakeHomePins(val layouts: FakeHomeLayoutRepository = FakeHomeLayoutRepository()) : HomePins {
    override val available = true
    val said = mutableListOf<String>()
    var refreshes = 0

    override fun pinned(pin: Pin): Flow<Boolean> = layouts.layout.map { it?.layout?.isPinned(pin) == true }.distinctUntilChanged()

    override fun refresh() {
        refreshes++
        kotlinx.coroutines.runBlocking { runCatching { layouts.load(force = true) } }
    }

    override fun toggle(pin: Pin) {
        kotlinx.coroutines.runBlocking {
            val was = layouts.layout.value?.layout?.isPinned(pin) == true
            if (was) layouts.unpin(pin) else layouts.pin(pin)
            said += if (was) HOME_UNPINNED else HOME_PINNED
        }
    }
}

fun card(
    type: String,
    id: String?,
    title: String,
    subtitle: String? = null,
    coverHash: String? = null,
    coverId: String? = id,
    view: String? = null,
    kind: String? = null,
    podcastId: String? = null,
    podcastTitle: String? = null,
    durationMs: Long? = null,
    pubDate: Long? = null,
    progress: HomeCardProgress? = null,
    coverAlbumId: String? = null,
) = HomeCard(
    type = type, id = id, view = view, title = title, subtitle = subtitle, coverHash = coverHash, coverId = coverId,
    coverAlbumId = coverAlbumId, kind = kind, podcastId = podcastId, podcastTitle = podcastTitle, durationMs = durationMs,
    pubDate = pubDate, libraryId = if (type == "episode") "lib-pods" else null, progress = progress,
)

fun resolved(id: String, kind: String, vararg items: HomeCard, title: String = HomeKinds.defaultTitle(kind)) =
    HomeResolvedRow(id, kind, title, items.toList())

/** A customized Home: renamed shortcuts, continue (books and episodes), a pinned row of every type, new episodes, recent. */
fun customRows(): List<HomeResolvedRow> = listOf(
    resolved(
        "shortcuts", HomeKinds.SHORTCUTS,
        card("playlist", "pl1", "Road trip"), card("album", "a2", "Goldberg Variations", coverHash = "h2"),
        card("liked", null, "Liked songs"), card("book", "b5", "Frankenstein"),
    ),
    resolved(
        "pinned1", HomeKinds.PINNED,
        card("book", "b3", "The Odyssey", subtitle = "Homer", coverHash = "h3"),
        card("podcast", "pod-field-notes", "Field Notes", subtitle = "A show"),
        card("album", "a1", "Nocturnes", subtitle = "Chopin", coverHash = "h1"),
        card("artist", "ar1", "Glenn Gould"),
        card("genre", "g1", "Baroque", subtitle = "12 tracks"),
        card("library", "lm", "Music", kind = "music"),
        card("liked", null, "Liked songs"),
        card("view", null, "Books in progress", view = "books_in_progress"),
        title = "Favorites",
    ),
    resolved(
        "continue_books", HomeKinds.CONTINUE_BOOKS,
        card("book", "b1", "Pride and Prejudice", durationMs = 41_700_000, progress = HomeCardProgress(25_850_000, 41_700_000)),
        title = "Continue books",
    ),
    resolved(
        "new_episodes", HomeKinds.NEW_EPISODES,
        card("episode", "e2", "Ep. 215: The lighthouse keepers", podcastId = "pod-field-notes", podcastTitle = "Field Notes", durationMs = 2_760_000, pubDate = NOW - 2 * 3_600_000),
        card("episode", "e3", "How bridges fail", podcastId = "pod-load-path", podcastTitle = "Load Path", durationMs = 3_840_000, pubDate = NOW - 26 * 3_600_000),
    ),
    resolved(
        "recent", HomeKinds.RECENTLY_ADDED,
        card("book", "b4", "Dracula", subtitle = "Bram Stoker"), card("album", "a2", "Goldberg Variations", subtitle = "Glenn Gould"),
    ),
)

fun richHomeWithRows(rows: List<HomeResolvedRow>? = customRows()): HomeData = richHome().copy(rows = rows)

val allViews = HomeView.entries
