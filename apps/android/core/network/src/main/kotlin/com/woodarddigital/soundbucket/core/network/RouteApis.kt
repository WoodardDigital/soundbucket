package com.woodarddigital.soundbucket.core.network

import com.woodarddigital.soundbucket.core.model.AlbumDetail
import com.woodarddigital.soundbucket.core.model.AlbumsResponse
import com.woodarddigital.soundbucket.core.model.ArtistDetail
import com.woodarddigital.soundbucket.core.model.ArtistsResponse
import com.woodarddigital.soundbucket.core.model.BookmarksResponse
import com.woodarddigital.soundbucket.core.model.SermonDetail
import com.woodarddigital.soundbucket.core.model.SermonPlayedRequest
import com.woodarddigital.soundbucket.core.model.SermonProgress
import com.woodarddigital.soundbucket.core.model.SermonsResponse
import com.woodarddigital.soundbucket.core.model.ClientErrorReport
import com.woodarddigital.soundbucket.core.model.EpisodeStreamResponse
import com.woodarddigital.soundbucket.core.model.ItemStreamResponse
import com.woodarddigital.soundbucket.core.model.OkResponse
import com.woodarddigital.soundbucket.core.model.RadioRequest
import com.woodarddigital.soundbucket.core.model.RadioResponse
import com.woodarddigital.soundbucket.core.model.TrackStreamsRequest
import com.woodarddigital.soundbucket.core.model.TrackStreamsResponse
import com.woodarddigital.soundbucket.core.model.EpisodeDetail
import com.woodarddigital.soundbucket.core.model.EpisodesResponse
import com.woodarddigital.soundbucket.core.model.GenreDetail
import com.woodarddigital.soundbucket.core.model.GenresResponse
import com.woodarddigital.soundbucket.core.model.HiddenEpisodesRequest
import com.woodarddigital.soundbucket.core.model.HomeLayoutPut
import com.woodarddigital.soundbucket.core.model.HomeLayoutResponse
import com.woodarddigital.soundbucket.core.model.HomePinRequest
import com.woodarddigital.soundbucket.core.model.HomeResponse
import com.woodarddigital.soundbucket.core.model.ItemBookmarksResponse
import com.woodarddigital.soundbucket.core.model.ItemDetail
import com.woodarddigital.soundbucket.core.model.ItemsResponse
import com.woodarddigital.soundbucket.core.model.LikeIdsResponse
import com.woodarddigital.soundbucket.core.model.LikesResponse
import com.woodarddigital.soundbucket.core.model.MusicHomeResponse
import com.woodarddigital.soundbucket.core.model.MusicSearchResponse
import com.woodarddigital.soundbucket.core.model.PlaylistDetail
import com.woodarddigital.soundbucket.core.model.PlaylistTagPlay
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.PlaylistsResponse
import com.woodarddigital.soundbucket.core.model.PodcastDetail
import com.woodarddigital.soundbucket.core.model.PodcastSearchResponse
import com.woodarddigital.soundbucket.core.model.PodcastsResponse
import com.woodarddigital.soundbucket.core.model.ProgressListResponse
import com.woodarddigital.soundbucket.core.model.RequestsConfig
import com.woodarddigital.soundbucket.core.model.SyncRequest
import com.woodarddigital.soundbucket.core.model.SyncResponse
import com.woodarddigital.soundbucket.core.model.TracksResponse
import com.woodarddigital.soundbucket.core.model.BulkLikeRequest
import com.woodarddigital.soundbucket.core.model.BulkLikeResponse
import com.woodarddigital.soundbucket.core.model.ClearPreservedRequest
import com.woodarddigital.soundbucket.core.model.ClearPreservedResponse
import com.woodarddigital.soundbucket.core.model.DiscoverResponse
import com.woodarddigital.soundbucket.core.model.EpisodePinRequest
import com.woodarddigital.soundbucket.core.model.LikeResponse
import com.woodarddigital.soundbucket.core.model.PlaylistAddRequest
import com.woodarddigital.soundbucket.core.model.PlaylistAddResponse
import com.woodarddigital.soundbucket.core.model.PlaylistCreateRequest
import com.woodarddigital.soundbucket.core.model.PlaylistOrderRequest
import com.woodarddigital.soundbucket.core.model.PodcastCreateRequest
import com.woodarddigital.soundbucket.core.model.PodcastPatchRequest
import com.woodarddigital.soundbucket.core.model.PodcastRefreshResponse
import com.woodarddigital.soundbucket.core.model.SmartPreviewRequest
import com.woodarddigital.soundbucket.core.model.SmartPreviewResponse
import kotlinx.serialization.json.JsonObject
import retrofit2.http.Body
import retrofit2.http.DELETE
import retrofit2.http.GET
import retrofit2.http.HTTP
import retrofit2.http.PATCH
import retrofit2.http.POST
import retrofit2.http.PUT
import retrofit2.http.Path
import retrofit2.http.Query

// One interface per server route file. Every call throws ApiException on failure (see ErrorMappingInterceptor).
// A null query argument is left out of the URL, so the server's defaults apply.

/** `routes/items.ts`: books and the home screen. */
interface ItemsApi {
    @GET("api/home")
    suspend fun home(): HomeResponse

    /** The member's Home layout (the default one until they customize it). */
    @GET("api/home/layout")
    suspend fun homeLayout(): HomeLayoutResponse

    /** Saves the whole layout. Strict: anything the server does not know is `400 invalid_layout`. */
    @PUT("api/home/layout")
    suspend fun putHomeLayout(@Body body: HomeLayoutPut): HomeLayoutResponse

    /** Back to the default layout (204). */
    @DELETE("api/home/layout")
    suspend fun resetHomeLayout()

    /** Pins a thing to [HomePinRequest.rowId], or to the first pinned row. */
    @POST("api/home/pins")
    suspend fun pinToHome(@Body body: HomePinRequest): HomeLayoutResponse

    /** Takes a pin off one pinned row, or off all of them. A body on DELETE, so not `@DELETE`. */
    @HTTP(method = "DELETE", path = "api/home/pins", hasBody = true)
    suspend fun unpinFromHome(@Body body: HomePinRequest): HomeLayoutResponse

    /** Takes episodes off Home's Continue listening and New episodes (204). Ids the caller can't see are ignored. */
    @POST("api/home/hidden-episodes")
    suspend fun hideHomeEpisodes(@Body body: HiddenEpisodesRequest)

    /** Puts a hidden episode back on Home (204). */
    @DELETE("api/home/hidden-episodes/{id}")
    suspend fun unhideHomeEpisode(@Path("id") id: String)

    /** [sort]: added, title, author, progress. [status]: inprogress, notstarted, finished. [limit] is 1..200. */
    @GET("api/items")
    suspend fun items(
        @Query("kind") kind: String = "book",
        @Query("library") library: String? = null,
        @Query("q") q: String? = null,
        @Query("sort") sort: String? = null,
        @Query("order") order: String? = null,
        @Query("status") status: String? = null,
        @Query("limit") limit: Int? = null,
        @Query("offset") offset: Int? = null,
        /** `books` (the server's default), `sermons` or `all`. An older server ignores it. */
        @Query("layout") layout: String? = null,
    ): ItemsResponse

    @GET("api/items/{id}")
    suspend fun item(@Path("id") id: String): ItemDetail

    /** A sermon's detail, for the book routes' fallback when a book id turns out to be a sermon (404 from [item]). */
    @GET("api/sermons/{id}")
    suspend fun sermon(@Path("id") id: String): SermonDetail

    @GET("api/items/{id}/bookmarks")
    suspend fun itemBookmarks(@Path("id") id: String): ItemBookmarksResponse
}

/** `routes/sermons.ts`: the Sermons section (docs/SERMONS.md). Playback, downloads and progress writes use the book routes. */
interface SermonsApi {
    /** [preacher] and [series] are facet ids; [status]: all, unplayed, inprogress, played; [sort]: newest, oldest, title. */
    @GET("api/sermons")
    suspend fun sermons(
        @Query("preacher") preacher: String? = null,
        @Query("series") series: String? = null,
        @Query("q") q: String? = null,
        @Query("status") status: String? = null,
        @Query("sort") sort: String? = null,
        @Query("limit") limit: Int? = null,
        @Query("offset") offset: Int? = null,
    ): SermonsResponse

    @GET("api/sermons/{id}")
    suspend fun sermon(@Path("id") id: String): SermonDetail

    /** Played keeps the position at the end; unplayed clears it to 0. Answers the new progress. */
    @POST("api/sermons/{id}/played")
    suspend fun setPlayed(@Path("id") id: String, @Body body: SermonPlayedRequest): SermonProgress
}

/** `routes/progress.ts` and `music-personal.ts`: everything the offline sync engine pulls and pushes. */
interface ProgressApi {
    /** Rows written on the server after [updatedSince] (epoch ms, server time). Omit for everything. */
    @GET("api/progress")
    suspend fun progress(@Query("updatedSince") updatedSince: Long? = null): ProgressListResponse

    /** Bookmark upserts and tombstones changed after [updatedSince] (S2). */
    @GET("api/bookmarks")
    suspend fun bookmarks(@Query("updatedSince") updatedSince: Long? = null): BookmarksResponse

    @POST("api/sync")
    suspend fun sync(@Body body: SyncRequest): SyncResponse

    @GET("api/likes/ids")
    suspend fun likeIds(): LikeIdsResponse
}

/** `routes/music.ts`, `music-personal.ts` and `playlists.ts`. */
interface MusicApi {
    /** [sort]: added, title, artist, year. */
    @GET("api/albums")
    suspend fun albums(
        @Query("library") library: String? = null,
        @Query("artist") artist: String? = null,
        @Query("q") q: String? = null,
        @Query("sort") sort: String? = null,
        @Query("order") order: String? = null,
        @Query("limit") limit: Int? = null,
        @Query("offset") offset: Int? = null,
    ): AlbumsResponse

    @GET("api/albums/{id}")
    suspend fun album(@Path("id") id: String): AlbumDetail

    @GET("api/artists")
    suspend fun artists(
        @Query("library") library: String? = null,
        @Query("q") q: String? = null,
        @Query("limit") limit: Int? = null,
        @Query("offset") offset: Int? = null,
    ): ArtistsResponse

    @GET("api/artists/{id}")
    suspend fun artist(@Path("id") id: String): ArtistDetail

    @GET("api/music/genres")
    suspend fun genres(@Query("library") library: String? = null): GenresResponse

    @GET("api/music/genres/{id}")
    suspend fun genre(
        @Path("id") id: String,
        @Query("limit") limit: Int? = null,
        @Query("offset") offset: Int? = null,
    ): GenreDetail

    /** [sort]: title, artist, album, added. */
    @GET("api/tracks")
    suspend fun tracks(
        @Query("library") library: String? = null,
        @Query("q") q: String? = null,
        @Query("sort") sort: String? = null,
        @Query("order") order: String? = null,
        @Query("limit") limit: Int? = null,
        @Query("offset") offset: Int? = null,
    ): TracksResponse

    /** One song, as a row of [tracks]. An older server has no such route and answers 404. */
    @GET("api/tracks/{id}")
    suspend fun track(@Path("id") id: String): TrackSummary

    @GET("api/music/search")
    suspend fun search(@Query("q") q: String, @Query("limit") limit: Int? = null): MusicSearchResponse

    @GET("api/music/home")
    suspend fun home(): MusicHomeResponse

    /** [system] = 1 also returns the Liked Songs entry. [trackId] marks which lists already contain the track. */
    @GET("api/playlists")
    suspend fun playlists(
        @Query("system") system: Int? = null,
        @Query("trackId") trackId: String? = null,
    ): PlaylistsResponse

    @GET("api/playlists/{id}")
    suspend fun playlist(@Path("id") id: String): PlaylistDetail

    /** [sort]: liked, title, artist, album. */
    @GET("api/likes")
    suspend fun likes(
        @Query("sort") sort: String? = null,
        @Query("order") order: String? = null,
        @Query("limit") limit: Int? = null,
        @Query("offset") offset: Int? = null,
    ): LikesResponse

    // --- writes (A4). Write routes share a limit of 120 a minute per session. ---

    /** Idempotent. 404 `not_found` (unknown or hidden), 409 `likes_full`. */
    @PUT("api/tracks/{id}/like")
    suspend fun like(@Path("id") id: String): LikeResponse

    /** Idempotent, also for a track that is no longer reachable. */
    @DELETE("api/tracks/{id}/like")
    suspend fun unlike(@Path("id") id: String): LikeResponse

    /** 1 to 500 ids. */
    @POST("api/likes")
    suspend fun setLikes(@Body body: BulkLikeRequest): BulkLikeResponse

    @POST("api/playlists")
    suspend fun createPlaylist(@Body body: PlaylistCreateRequest): PlaylistDetail

    /** [body] holds `name`, `rules` and/or `coverAlbumId` (an explicit `null` clears the cover). */
    @PATCH("api/playlists/{id}")
    suspend fun patchPlaylist(@Path("id") id: String, @Body body: JsonObject): PlaylistSummary

    /** What a tag tap plays, for any member once the owner allows it (404 otherwise, and from an older server). */
    @GET("api/playlists/{id}/tag-play")
    suspend fun playlistTagPlay(@Path("id") id: String): PlaylistTagPlay

    /** Owner only (204). */
    @PUT("api/playlists/{id}/tag-play")
    suspend fun allowTagPlay(@Path("id") id: String)

    /** Owner only (204). */
    @DELETE("api/playlists/{id}/tag-play")
    suspend fun denyTagPlay(@Path("id") id: String)

    /** 204, also for an unknown id. */
    @DELETE("api/playlists/{id}")
    suspend fun deletePlaylist(@Path("id") id: String)

    @POST("api/playlists/{id}/tracks")
    suspend fun addToPlaylist(@Path("id") id: String, @Body body: PlaylistAddRequest): PlaylistAddResponse

    /** 204, also for a track that is not in the playlist. */
    @DELETE("api/playlists/{id}/tracks/{trackId}")
    suspend fun removeFromPlaylist(@Path("id") id: String, @Path("trackId") trackId: String)

    /** The list must be exactly the playlist's entries (unavailable ones included). 409 `order_mismatch` otherwise. */
    @PUT("api/playlists/{id}/order")
    suspend fun orderPlaylist(@Path("id") id: String, @Body body: PlaylistOrderRequest): PlaylistDetail

    @POST("api/playlists/preview")
    suspend fun previewSmart(@Body body: SmartPreviewRequest): SmartPreviewResponse

    @POST("api/playlists/{id}/freeze")
    suspend fun freezePlaylist(@Path("id") id: String): PlaylistDetail

    @POST("api/playlists/{id}/reshuffle")
    suspend fun reshufflePlaylist(@Path("id") id: String): PlaylistDetail
}

/** `routes/podcasts.ts` and `episodes.ts`. Podcast routes answer 503 `podcasts_disabled` when the feature is off. */
interface PodcastsApi {
    @GET("api/podcasts")
    suspend fun podcasts(
        @Query("library") library: String? = null,
        @Query("followed") followed: Boolean? = null,
        @Query("q") q: String? = null,
        @Query("limit") limit: Int? = null,
        @Query("offset") offset: Int? = null,
    ): PodcastsResponse

    @GET("api/podcasts/{id}")
    suspend fun podcast(@Path("id") id: String): PodcastDetail

    /** [sort]: newest, oldest. [filter]: all, unplayed. */
    @GET("api/podcasts/{id}/episodes")
    suspend fun podcastEpisodes(
        @Path("id") id: String,
        @Query("sort") sort: String? = null,
        @Query("filter") filter: String? = null,
        @Query("limit") limit: Int? = null,
        @Query("offset") offset: Int? = null,
    ): EpisodesResponse

    /** Newest episodes across shows. [followed] limits to followed shows; [unplayed] hides finished ones. */
    @GET("api/episodes")
    suspend fun episodes(
        @Query("followed") followed: Boolean? = null,
        @Query("unplayed") unplayed: Boolean? = null,
        @Query("sort") sort: String? = null,
        @Query("limit") limit: Int? = null,
        @Query("offset") offset: Int? = null,
    ): EpisodesResponse

    @GET("api/episodes/{id}")
    suspend fun episode(@Path("id") id: String): EpisodeDetail

    @GET("api/podcasts/search")
    suspend fun search(@Query("q") q: String, @Query("limit") limit: Int? = null): PodcastSearchResponse

    // --- writes (A4). Management writes share a limit of 20 a minute per session. ---

    /** iTunes directory lookup through the server. 404 when the server has no search, 429 `rate_limited`, 502 `search_unavailable`. */
    @GET("api/podcasts/discover")
    suspend fun discover(@Query("q") q: String, @Query("limit") limit: Int? = null): DiscoverResponse

    @POST("api/podcasts")
    suspend fun createPodcast(@Body body: PodcastCreateRequest): PodcastDetail

    @PATCH("api/podcasts/{id}")
    suspend fun patchPodcast(@Path("id") id: String, @Body body: PodcastPatchRequest): PodcastDetail

    /** 204. [deletePreserved] 1 also deletes stored copies from the bucket. */
    @DELETE("api/podcasts/{id}")
    suspend fun deletePodcast(@Path("id") id: String, @Query("deletePreserved") deletePreserved: Int? = null)

    @POST("api/podcasts/{id}/refresh")
    suspend fun refreshPodcast(@Path("id") id: String): PodcastRefreshResponse

    @POST("api/podcasts/{id}/preserved/clear")
    suspend fun clearPreserved(@Path("id") id: String, @Body body: ClearPreservedRequest): ClearPreservedResponse

    @PUT("api/podcasts/{id}/follow")
    suspend fun follow(@Path("id") id: String)

    @DELETE("api/podcasts/{id}/follow")
    suspend fun unfollow(@Path("id") id: String)

    /** Library admins only. */
    @PUT("api/episodes/{id}/pin")
    suspend fun pinEpisode(@Path("id") id: String, @Body body: EpisodePinRequest): EpisodeDetail
}

/** `routes/requests.ts`. A 404 means the route is not mounted (requests off). */
interface RequestsApi {
    @GET("api/requests/config")
    suspend fun config(): RequestsConfig
}

/** Stream URLs, radio and playback error reports (`routes/playback.ts`, `music.ts`, `episodes.ts`, `client-errors.ts`). */
interface PlaybackApi {
    @GET("api/items/{id}/stream")
    suspend fun itemStream(@Path("id") id: String): ItemStreamResponse

    /** One call for up to 10 tracks. Ids the caller cannot play come back in `unavailable`. */
    @POST("api/tracks/streams")
    suspend fun trackStreams(@Body body: TrackStreamsRequest): TrackStreamsResponse

    @GET("api/episodes/{id}/stream")
    suspend fun episodeStream(@Path("id") id: String): EpisodeStreamResponse

    /** Rate limited to 30 per minute per user. */
    @POST("api/music/radio")
    suspend fun radio(@Body body: RadioRequest): RadioResponse

    @POST("api/client-errors")
    suspend fun clientError(@Body body: ClientErrorReport): OkResponse
}
