package com.woodarddigital.soundbucket.core.network

import com.woodarddigital.soundbucket.core.model.AdminSharesResponse
import com.woodarddigital.soundbucket.core.model.CreateShareRequest
import com.woodarddigital.soundbucket.core.model.ShareOut
import com.woodarddigital.soundbucket.core.model.SharesResponse
import retrofit2.http.Body
import retrofit2.http.DELETE
import retrofit2.http.GET
import retrofit2.http.POST
import retrofit2.http.Path
import retrofit2.http.Query

/**
 * Snippet sharing (`routes/shares.ts`). `GET api/shares` answers even when sharing is off (`limits.enabled` false).
 * Failures throw [ApiException]: 403 `sharing_disabled`, 400 `invalid_range` (with [ApiException.maxMs] and
 * [ApiException.minMs]), 400 `range_too_short`, 400 `playlist_too_long` (with [ApiException.maxTracks]), 400 `empty_playlist`, 403 `playlist_sharing_disabled`,
 * 404 `not_found`, 409 `too_many_shares`, 429 `rate_limited`, 503 `share_busy`.
 */
interface SharesApi {
    @GET("api/shares")
    suspend fun list(): SharesResponse

    @POST("api/shares")
    suspend fun create(@Body body: CreateShareRequest): ShareOut

    @GET("api/shares/{id}")
    suspend fun get(@Path("id") id: String): ShareOut

    /** `204`; the owner, or an admin for anyone's. */
    @DELETE("api/shares/{id}")
    suspend fun revoke(@Path("id") id: String)

    @GET("api/admin/shares")
    suspend fun adminList(
        @Query("userId") userId: String? = null,
        @Query("cursor") cursor: String? = null,
        @Query("limit") limit: Int? = null,
    ): AdminSharesResponse
}
