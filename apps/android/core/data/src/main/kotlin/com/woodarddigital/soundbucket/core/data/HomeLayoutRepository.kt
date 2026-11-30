package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.HomeLayout
import com.woodarddigital.soundbucket.core.model.HomeLayoutPut
import com.woodarddigital.soundbucket.core.model.HomeLayoutResponse
import com.woodarddigital.soundbucket.core.model.HomePinRequest
import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.core.network.ItemsApi
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * The member's Home layout (`/api/home/layout`) and its pins. Every call needs the server, so nothing is queued: a
 * failure throws the `ApiException` for the caller to show (`managementMessage()`). The last answer is kept in memory
 * so the Pin to Home menus can tell what is already pinned; a change also refreshes the cached Home so it shows at once.
 */
interface HomeLayoutRepository {
    /** The last layout the server sent, or null before the first answer. */
    val layout: StateFlow<HomeLayoutResponse?>

    /** Reads the layout. Without [force] a layout already held is returned as is. */
    suspend fun load(force: Boolean = false): HomeLayoutResponse

    suspend fun save(layout: HomeLayout): HomeLayoutResponse

    /** Back to the default layout (after a confirm). */
    suspend fun reset(): HomeLayoutResponse

    /** Pins to [rowId], or to the first pinned row (a row titled "Pinned" is created when there is none). */
    suspend fun pin(pin: Pin, rowId: String? = null): HomeLayoutResponse

    /** Unpins from [rowId], or from every pinned row. */
    suspend fun unpin(pin: Pin, rowId: String? = null): HomeLayoutResponse
}

/** Is [pin] in any pinned row of this layout (or in [rowId])? */
fun HomeLayout.isPinned(pin: Pin, rowId: String? = null): Boolean =
    rows.any { r -> r.kind == "pinned" && (rowId == null || r.id == rowId) && r.pins.orEmpty().any { it.key == pin.key } }

@Singleton
class NetworkHomeLayoutRepository @Inject internal constructor(
    private val api: ItemsApi,
    private val books: BooksRepository,
) : HomeLayoutRepository, LocalWiper {
    private val state = MutableStateFlow<HomeLayoutResponse?>(null)
    override val layout: StateFlow<HomeLayoutResponse?> = state.asStateFlow()

    override suspend fun load(force: Boolean): HomeLayoutResponse {
        state.value?.takeIf { !force }?.let { return it }
        return api.homeLayout().also { state.value = it }
    }

    override suspend fun save(layout: HomeLayout) = changed { api.putHomeLayout(HomeLayoutPut(layout)) }

    override suspend fun reset(): HomeLayoutResponse = changed {
        api.resetHomeLayout()
        HomeLayoutResponse(HomeLayout.default(), isDefault = true, updatedAt = null)
    }

    override suspend fun pin(pin: Pin, rowId: String?) = changed { api.pinToHome(HomePinRequest(pin, rowId)) }

    override suspend fun unpin(pin: Pin, rowId: String?) = changed { api.unpinFromHome(HomePinRequest(pin, rowId)) }

    private suspend fun changed(call: suspend () -> HomeLayoutResponse): HomeLayoutResponse {
        val answer = call()
        state.value = answer
        // Home draws from its own cache; fetch it again so the change is there when the person gets back.
        try {
            books.refreshHome(force = true)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // The change is saved; Home catches up on its next refresh.
        }
        return answer
    }

    override suspend fun wipe() {
        state.value = null
    }
}
