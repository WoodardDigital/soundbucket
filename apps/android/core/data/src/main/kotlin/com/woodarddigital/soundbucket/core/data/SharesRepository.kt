package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.AdminShareOut
import com.woodarddigital.soundbucket.core.model.CreateShareRequest
import com.woodarddigital.soundbucket.core.model.ShareLimits
import com.woodarddigital.soundbucket.core.model.ShareOut
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.SharesApi
import javax.inject.Inject
import javax.inject.Singleton
import okhttp3.HttpUrl

/** The caller's active links and the server's settings. */
data class MyShares(val limits: ShareLimits, val shares: List<ShareOut>)

/** One page of everyone's links (admin). */
data class AdminSharesPage(val shares: List<AdminShareOut>, val nextCursor: String?)

/**
 * Snippet sharing. Every call needs the server: there is nothing cached and nothing queued, so each one throws
 * [ApiException] (check [ApiException.isNetwork] for "offline"). URLs come back absolute.
 */
interface SharesRepository {
    suspend fun mine(): MyShares
    /** [startMs] and [endMs] are null for a playlist, which has no range. */
    suspend fun create(kind: String, id: String, startMs: Long? = null, endMs: Long? = null): ShareOut
    suspend fun get(id: String): ShareOut
    suspend fun revoke(id: String)
    suspend fun adminList(userId: String? = null, cursor: String? = null, limit: Int = 50): AdminSharesPage
}

@Singleton
class NetworkSharesRepository @Inject constructor(
    private val api: SharesApi,
    private val settings: ClientSettings,
) : SharesRepository {
    override suspend fun mine(): MyShares {
        val base = settings.currentServer()
        val r = api.list()
        return MyShares(r.limits, r.shares.map { it.withUrl(base) })
    }

    override suspend fun create(kind: String, id: String, startMs: Long?, endMs: Long?): ShareOut =
        api.create(CreateShareRequest(kind, id, startMs, endMs)).withUrl(settings.currentServer())

    override suspend fun get(id: String): ShareOut = api.get(id).withUrl(settings.currentServer())

    override suspend fun revoke(id: String) = api.revoke(id)

    override suspend fun adminList(userId: String?, cursor: String?, limit: Int): AdminSharesPage {
        val base = settings.currentServer()
        val r = api.adminList(userId, cursor, limit)
        return AdminSharesPage(r.shares.map { it.copy(url = absoluteShareUrl(it.url.ifEmpty { it.path }, base)) }, r.nextCursor)
    }

    private fun ShareOut.withUrl(base: HttpUrl?): ShareOut = copy(url = absoluteShareUrl(url.ifEmpty { path }, base))
}

/**
 * The link as people open it. The server answers an absolute URL unless it has no public address, when `url` is just
 * the path (`/s/<token>`): that is resolved against the server the app is signed in to (which may have a path prefix).
 */
fun absoluteShareUrl(url: String, base: HttpUrl?): String {
    if (!url.startsWith("/") || base == null) return url
    val prefix = base.encodedPath.trimEnd('/')
    return base.newBuilder().encodedPath("/").build().toString().trimEnd('/') + prefix + url
}
