package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.SyncStateDao
import com.woodarddigital.soundbucket.core.model.CreateRequestBody
import com.woodarddigital.soundbucket.core.model.CreateRequestResponse
import com.woodarddigital.soundbucket.core.model.MusicRequestView
import com.woodarddigital.soundbucket.core.model.RejectRequestBody
import com.woodarddigital.soundbucket.core.model.RequestListResponse
import com.woodarddigital.soundbucket.core.model.RequestSearchResult
import com.woodarddigital.soundbucket.core.model.RequestStatus
import com.woodarddigital.soundbucket.core.model.RequestsConfig
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.RequestsApi
import com.woodarddigital.soundbucket.core.network.RequestsManageApi
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException

/** Album requests (Lidarr). Not cached: the lists are small and the screens refresh them when opened. */
@Singleton
class RequestsRepository @Inject constructor(
    private val config: RequestsApi,
    private val api: RequestsManageApi,
    private val seen: RequestsSeen,
) {
    /**
     * How many of this person's requests became ready since they last opened My requests (the web's badge on Music and
     * Library). At most one page of [PAGE] ready requests is checked; 0 when it can't be read.
     */
    suspend fun readyCount(): Int = try {
        val since = seen.get()
        api.list(mine = 1, status = RequestStatus.AVAILABLE, limit = PAGE, cursor = null).requests.count { (it.availableAt ?: 0) > since }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        0
    }

    /** My requests was opened: what is ready now is no longer news. */
    suspend fun markSeen(at: Long = System.currentTimeMillis()) = seen.set(at)

    /**
     * `GET /api/requests/config`. Null when the routes are not mounted (404): the screens then hide requests. Other
     * failures (offline, 5xx) throw, so a caller can tell "off" from "could not check".
     */
    suspend fun config(): RequestsConfig? = try {
        config.config()
    } catch (e: CancellationException) {
        throw e
    } catch (e: ApiException) {
        if (e.status == 404) null else throw e
    }

    suspend fun search(q: String): List<RequestSearchResult> = api.search(q.trim()).results

    suspend fun create(mbid: String): CreateRequestResponse = api.create(CreateRequestBody(mbid))

    /** [mine]: limit an approver to their own and watched requests (members always get just theirs). */
    suspend fun list(mine: Boolean, status: String? = null, cursor: String? = null, limit: Int = PAGE): RequestListResponse =
        api.list(mine = if (mine) 1 else null, status = status, limit = limit, cursor = cursor)

    suspend fun approve(id: String): MusicRequestView = api.approve(id).request

    suspend fun reject(id: String, reason: String?): MusicRequestView =
        api.reject(id, RejectRequestBody(reason?.trim()?.ifEmpty { null })).request

    suspend fun cancel(id: String): MusicRequestView = api.cancel(id).request

    suspend fun retry(id: String): MusicRequestView = api.retry(id).request

    /** Approvers: any request. The requester: their own once it is settled (see `canDelete`). */
    suspend fun delete(id: String) = api.delete(id)

    companion object {
        const val PAGE = 50
    }
}

/** Whether a request still moves (the web re-reads these). */
val MusicRequestView.isOpen: Boolean get() = status in RequestStatus.OPEN

/** The user-facing sentence for a failed request call (the web's `requestError`). */
fun Throwable.requestMessage(): String {
    val e = this as? ApiException ?: return "Something went wrong. Try again."
    if (e.isNetwork) return "Can't reach the server."
    return when {
        e.code == "request_quota" -> "You've used all of today's requests. You can request again tomorrow."
        e.code == "too_many_open_requests" -> "You have a lot of requests open already. Try again when some are ready."
        e.code == "lidarr_unavailable" || e.code == "lidarr_disabled" || e.status == 503 -> "Requests are unavailable right now. Try again later."
        e.code == "requests_not_allowed" -> "Album requests aren't turned on for your account."
        e.code == "already_in_library" -> "That album is already in your library."
        e.code == "already_requested" -> "Someone already asked for this."
        e.code == "invalid_state" -> "That request has already moved on."
        e.code == "forbidden" -> "You can't do that with this request."
        e.code == "request_not_found" -> "That request is already gone."
        e.code == "rate_limited" || e.status == 429 -> "Too many searches. Wait a moment and try again."
        else -> "Something went wrong. Try again."
    }
}

/** When this person last opened My requests (ms), per account: the web keeps it in localStorage per user. */
interface RequestsSeen {
    suspend fun get(): Long

    suspend fun set(at: Long)

    /** For tests and previews. */
    class InMemory(private var at: Long = 0) : RequestsSeen {
        override suspend fun get(): Long = at

        override suspend fun set(at: Long) {
            this.at = at
        }
    }
}

/** In `sync_state`, which is cleared when the account changes. */
class RoomRequestsSeen @Inject internal constructor(private val syncState: SyncStateDao) : RequestsSeen {
    override suspend fun get(): Long = syncState.getLong(KEY) ?: 0

    override suspend fun set(at: Long) = syncState.setLong(KEY, at)

    private companion object {
        const val KEY = "requests:seenAt"
    }
}
