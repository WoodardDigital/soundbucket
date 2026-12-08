package com.woodarddigital.soundbucket.core.network

import com.woodarddigital.soundbucket.core.model.EpisodeSegmentsResponse
import com.woodarddigital.soundbucket.core.model.YoutubeCreated
import com.woodarddigital.soundbucket.core.model.SegmentFlagBody
import com.woodarddigital.soundbucket.core.model.SegmentFlagResponse
import com.woodarddigital.soundbucket.core.model.SkipPrefsResponse
import com.woodarddigital.soundbucket.core.model.YoutubeConfig
import com.woodarddigital.soundbucket.core.model.YoutubePodcastCreateRequest
import com.woodarddigital.soundbucket.core.model.YoutubeResolveRequest
import com.woodarddigital.soundbucket.core.model.YoutubeResolved
import kotlinx.serialization.json.JsonObject
import retrofit2.Response
import retrofit2.http.Body
import retrofit2.http.DELETE
import retrofit2.http.GET
import retrofit2.http.Header
import retrofit2.http.POST
import retrofit2.http.PUT
import retrofit2.http.Path
import retrofit2.http.Query

/** `routes/skip.ts`: segments, the member's skip modes and flags. Every route needs a session. */
interface SkipApi {
    /**
     * [ifNoneMatch] is the stored ETag. A 304 comes back as an [ApiException] with status 304 (the error mapping treats
     * every non-2xx as a failure), so callers catch that and keep what they have.
     */
    @GET("api/episodes/{id}/segments")
    suspend fun segments(@Path("id") id: String, @Header("If-None-Match") ifNoneMatch: String? = null): Response<EpisodeSegmentsResponse>

    @GET("api/skip-prefs")
    suspend fun prefs(): SkipPrefsResponse

    /** [body] is built with `skipPrefsBody`: a null value clears that category. The answer is the new effective prefs. */
    @PUT("api/skip-prefs/default")
    suspend fun setDefault(@Body body: JsonObject): SkipPrefsResponse

    @PUT("api/skip-prefs/shows/{itemId}")
    suspend fun setShow(@Path("itemId") itemId: String, @Body body: JsonObject): SkipPrefsResponse

    @DELETE("api/skip-prefs/shows/{itemId}")
    suspend fun clearShow(@Path("itemId") itemId: String): SkipPrefsResponse

    @POST("api/segments/{id}/flag")
    suspend fun flag(@Path("id") id: String, @Body body: SegmentFlagBody): SegmentFlagResponse

    /** Undoes a personal `off`. */
    @DELETE("api/segments/{id}/flag")
    suspend fun unflag(@Path("id") id: String): SegmentFlagResponse
}

/** The YouTube routes a member uses (spec 9.10). The admin routes are web-only. */
interface YoutubeApi {
    @GET("api/youtube/config")
    suspend fun config(): YoutubeConfig

    @POST("api/youtube/resolve")
    suspend fun resolve(@Body body: YoutubeResolveRequest, @Query("library") library: String? = null): YoutubeResolved

    /** `POST /api/podcasts` with `source` (answers 201 with the full show; 409 `already_subscribed`, 403/409 `youtube_disabled`, `youtube_channel_limit`). */
    @POST("api/podcasts")
    suspend fun createShow(@Body body: YoutubePodcastCreateRequest): YoutubeCreated
}
