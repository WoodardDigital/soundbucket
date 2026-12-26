package com.woodarddigital.soundbucket.core.network

import com.woodarddigital.soundbucket.core.model.AdminGrantResponse
import com.woodarddigital.soundbucket.core.model.AdminGrantsResponse
import com.woodarddigital.soundbucket.core.model.AdminInvitesResponse
import com.woodarddigital.soundbucket.core.model.AdminLibrariesResponse
import com.woodarddigital.soundbucket.core.model.AdminLibraryResponse
import com.woodarddigital.soundbucket.core.model.AdminLidarrStatus
import com.woodarddigital.soundbucket.core.model.AdminUploadsResponse
import com.woodarddigital.soundbucket.core.model.AdminUsage
import com.woodarddigital.soundbucket.core.model.AdminUserResponse
import com.woodarddigital.soundbucket.core.model.AdminUsersResponse
import com.woodarddigital.soundbucket.core.model.AuditResponse
import com.woodarddigital.soundbucket.core.model.ChangePasswordRequest
import com.woodarddigital.soundbucket.core.model.CreateAdminLibraryRequest
import com.woodarddigital.soundbucket.core.model.CreateAdminUserRequest
import com.woodarddigital.soundbucket.core.model.CreateDriveConnectionRequest
import com.woodarddigital.soundbucket.core.model.CreateInviteRequest
import com.woodarddigital.soundbucket.core.model.CreateLibraryRequest
import com.woodarddigital.soundbucket.core.model.CreateLibraryResponse
import com.woodarddigital.soundbucket.core.model.CreateRequestBody
import com.woodarddigital.soundbucket.core.model.CreateRequestResponse
import com.woodarddigital.soundbucket.core.model.CreateUploadRequest
import com.woodarddigital.soundbucket.core.model.DeleteLibraryResponse
import com.woodarddigital.soundbucket.core.model.DriveAuthorizeRequest
import com.woodarddigital.soundbucket.core.model.DriveAuthorizeResponse
import com.woodarddigital.soundbucket.core.model.DriveConnectionResponse
import com.woodarddigital.soundbucket.core.model.DriveConnectionsResponse
import com.woodarddigital.soundbucket.core.model.DriveDisconnectResponse
import com.woodarddigital.soundbucket.core.model.DriveFolderCheck
import com.woodarddigital.soundbucket.core.model.DriveFolderCheckRequest
import com.woodarddigital.soundbucket.core.model.DriveFolderPage
import com.woodarddigital.soundbucket.core.model.DriveLibraryStatus
import com.woodarddigital.soundbucket.core.model.DriveStatus
import com.woodarddigital.soundbucket.core.model.GrantBody
import com.woodarddigital.soundbucket.core.model.LibraryGrantResponse
import com.woodarddigital.soundbucket.core.model.LibraryGrantsResponse
import com.woodarddigital.soundbucket.core.model.LibraryListResponse
import com.woodarddigital.soundbucket.core.model.LibraryRemoval
import com.woodarddigital.soundbucket.core.model.LinkResponse
import com.woodarddigital.soundbucket.core.model.OkResponse
import com.woodarddigital.soundbucket.core.model.PreferencesResponse
import com.woodarddigital.soundbucket.core.model.PurgeRequest
import com.woodarddigital.soundbucket.core.model.PurgeResponse
import com.woodarddigital.soundbucket.core.model.RecoveryCodesRequest
import com.woodarddigital.soundbucket.core.model.StepUpFields
import com.woodarddigital.soundbucket.core.model.RecoveryCodesResponse
import com.woodarddigital.soundbucket.core.model.RejectRequestBody
import com.woodarddigital.soundbucket.core.model.RenameLibraryBody
import com.woodarddigital.soundbucket.core.model.RequestActionResponse
import com.woodarddigital.soundbucket.core.model.RequestListResponse
import com.woodarddigital.soundbucket.core.model.RequestSearchResponse
import com.woodarddigital.soundbucket.core.model.RevokedResponse
import com.woodarddigital.soundbucket.core.model.ScanBody
import com.woodarddigital.soundbucket.core.model.ScanStartResponse
import com.woodarddigital.soundbucket.core.model.SessionsResponse
import com.woodarddigital.soundbucket.core.model.ShareBody
import com.woodarddigital.soundbucket.core.model.StorageSummary
import com.woodarddigital.soundbucket.core.model.TotpDisableRequest
import com.woodarddigital.soundbucket.core.model.UploadListResponse
import com.woodarddigital.soundbucket.core.model.UploadPartResponse
import com.woodarddigital.soundbucket.core.model.UploadSessionResponse
import com.woodarddigital.soundbucket.core.model.UploadedDeleteResponse
import com.woodarddigital.soundbucket.core.model.UploadedListResponse
import kotlinx.serialization.json.JsonObject
import okhttp3.RequestBody
import retrofit2.Retrofit
import retrofit2.http.Body
import retrofit2.http.DELETE
import retrofit2.http.GET
import retrofit2.http.PATCH
import retrofit2.http.POST
import retrofit2.http.PUT
import retrofit2.http.Path
import retrofit2.http.Query
import kotlinx.serialization.json.Json
import okhttp3.MediaType.Companion.toMediaType
import retrofit2.converter.kotlinx.serialization.asConverterFactory
import okhttp3.OkHttpClient

// Phase A5: account, admin, uploads, Drive and album-request routes. Failures throw ApiException (ErrorMappingInterceptor).
// Bodies that must be able to send `null` ("clear this") are JsonObject: the client's Json drops null properties of classes.

/** `routes/me.ts` and `storage.ts`: preferences, password, two-factor, sessions, storage. */
interface AccountApi {
    @PATCH("api/me/preferences")
    suspend fun updatePreferences(@Body patch: JsonObject): PreferencesResponse

    @POST("api/me/password")
    suspend fun changePassword(@Body body: ChangePasswordRequest): OkResponse

    @POST("api/me/totp/disable")
    suspend fun totpDisable(@Body body: TotpDisableRequest): OkResponse

    @POST("api/me/recovery-codes")
    suspend fun recoveryCodes(@Body body: RecoveryCodesRequest): RecoveryCodesResponse

    @GET("api/me/sessions")
    suspend fun sessions(): SessionsResponse

    @DELETE("api/me/sessions/{id}")
    suspend fun revokeSession(@Path("id") id: String): OkResponse

    @GET("api/storage/summary")
    suspend fun storageSummary(): StorageSummary
}

/** `routes/admin.ts` and the library removal routes (`libraries.ts`). */
interface AdminApi {
    @GET("api/admin/users")
    suspend fun users(): AdminUsersResponse

    @POST("api/admin/users")
    suspend fun createUser(@Body body: CreateAdminUserRequest): AdminUserResponse

    @PATCH("api/admin/users/{id}")
    suspend fun updateUser(@Path("id") id: String, @Body body: JsonObject): AdminUserResponse

    @POST("api/admin/users/{id}/password-reset")
    suspend fun resetPassword(@Path("id") id: String, @Body body: StepUpFields): LinkResponse

    @POST("api/admin/users/{id}/totp-reset")
    suspend fun resetTotp(@Path("id") id: String, @Body body: StepUpFields): OkResponse

    @DELETE("api/admin/users/{id}/sessions")
    suspend fun revokeSessions(@Path("id") id: String): RevokedResponse

    @GET("api/admin/invites")
    suspend fun invites(): AdminInvitesResponse

    @POST("api/admin/invites")
    suspend fun createInvite(@Body body: CreateInviteRequest): LinkResponse

    @DELETE("api/admin/invites/{id}")
    suspend fun revokeInvite(@Path("id") id: String): OkResponse

    @GET("api/admin/libraries")
    suspend fun libraries(): AdminLibrariesResponse

    @POST("api/admin/libraries")
    suspend fun createLibrary(@Body body: CreateAdminLibraryRequest): AdminLibraryResponse

    @PATCH("api/admin/libraries/{id}")
    suspend fun renameLibrary(@Path("id") id: String, @Body body: RenameLibraryBody): AdminLibraryResponse

    @DELETE("api/admin/libraries/{id}")
    suspend fun deleteLibrary(@Path("id") id: String): DeleteLibraryResponse

    /** What a delete would do (admins and owners). */
    @GET("api/libraries/{id}/removal")
    suspend fun removal(@Path("id") id: String): LibraryRemoval

    @POST("api/libraries/{id}/purge")
    suspend fun purge(@Path("id") id: String, @Body body: PurgeRequest): PurgeResponse

    @GET("api/library-purges/{jobId}")
    suspend fun purgeJob(@Path("jobId") jobId: String): PurgeResponse

    @GET("api/libraries")
    suspend fun libraryList(): LibraryListResponse

    @POST("api/libraries/{id}/scan")
    suspend fun scan(@Path("id") id: String, @Body body: ScanBody = ScanBody()): ScanStartResponse

    @GET("api/admin/libraries/{id}/grants")
    suspend fun grants(@Path("id") libraryId: String): AdminGrantsResponse

    @PUT("api/admin/libraries/{id}/grants/{userId}")
    suspend fun setGrant(@Path("id") libraryId: String, @Path("userId") userId: String, @Body body: GrantBody): AdminGrantResponse

    @DELETE("api/admin/libraries/{id}/grants/{userId}")
    suspend fun removeGrant(@Path("id") libraryId: String, @Path("userId") userId: String): OkResponse

    @GET("api/admin/audit")
    suspend fun audit(
        @Query("limit") limit: Int? = null,
        @Query("before") before: Long? = null,
        @Query("action") action: String? = null,
        @Query("targetUserId") targetUserId: String? = null,
    ): AuditResponse

    @GET("api/admin/usage")
    suspend fun usage(): AdminUsage

    @GET("api/admin/uploads")
    suspend fun uploads(): AdminUploadsResponse

    @DELETE("api/admin/uploads/{id}")
    suspend fun abortUpload(@Path("id") id: String)

    @GET("api/admin/lidarr")
    suspend fun lidarr(): AdminLidarrStatus
}

/** `routes/uploads.ts`. The part PUT takes a sized [RequestBody], so the call has an exact Content-Length. */
interface UploadsApi {
    @POST("api/uploads")
    suspend fun create(@Body body: CreateUploadRequest): UploadSessionResponse

    /** The resume call: files in `uploading` carry `receivedParts`. */
    @GET("api/uploads/{id}")
    suspend fun upload(@Path("id") id: String): UploadSessionResponse

    @GET("api/uploads")
    suspend fun uploads(@Query("status") status: String = "all", @Query("limit") limit: Int = 20): UploadListResponse

    @PUT("api/uploads/{id}/files/{fileId}/parts/{n}")
    suspend fun putPart(
        @Path("id") id: String,
        @Path("fileId") fileId: String,
        @Path("n") n: Int,
        @Body body: RequestBody,
    ): UploadPartResponse

    @POST("api/uploads/{id}/complete")
    suspend fun complete(@Path("id") id: String, @Body body: JsonObject = JsonObject(emptyMap())): UploadSessionResponse

    @DELETE("api/uploads/{id}")
    suspend fun abort(@Path("id") id: String)

    @DELETE("api/uploads/{id}/files/{fileId}")
    suspend fun cancelFile(@Path("id") id: String, @Path("fileId") fileId: String)

    @GET("api/uploaded")
    suspend fun uploaded(@Query("limit") limit: Int = 50, @Query("offset") offset: Int = 0): UploadedListResponse

    @DELETE("api/uploaded/groups/{id}")
    suspend fun deleteUploaded(@Path("id") id: String): UploadedDeleteResponse

    /** A user library (or, with a `source`, a Drive library). */
    @POST("api/libraries")
    suspend fun createLibrary(@Body body: CreateLibraryRequest): CreateLibraryResponse
}

/** `routes/drive.ts` and the Drive parts of `libraries.ts`. */
interface DriveApi {
    @GET("api/drive/status")
    suspend fun status(): DriveStatus

    @GET("api/drive/connections")
    suspend fun connections(): DriveConnectionsResponse

    @GET("api/drive/connections/{id}")
    suspend fun connection(@Path("id") id: String): DriveConnectionResponse

    @POST("api/drive/connections")
    suspend fun createConnection(@Body body: CreateDriveConnectionRequest): DriveConnectionResponse

    @POST("api/drive/connections/{id}/authorize")
    suspend fun authorize(@Path("id") id: String, @Body body: DriveAuthorizeRequest): DriveAuthorizeResponse

    /** The app flow's last step: the one-time code from the return link. 200 means connected. */
    @POST("api/drive/connections/{id}/confirm")
    suspend fun confirm(@Path("id") id: String, @Body body: com.woodarddigital.soundbucket.core.model.DriveConfirmRequest): com.woodarddigital.soundbucket.core.model.DriveConfirmResponse

    @POST("api/drive/connections/{id}/test")
    suspend fun test(@Path("id") id: String, @Body body: JsonObject = JsonObject(emptyMap())): DriveConnectionResponse

    @DELETE("api/drive/connections/{id}")
    suspend fun disconnect(@Path("id") id: String): DriveDisconnectResponse

    /** The folder browser. [parent] is `root`, `shared` or a folder id; [pageToken] is the previous page's, opaque. */
    @GET("api/drive/connections/{id}/folders")
    suspend fun folders(
        @Path("id") id: String,
        @Query("parent") parent: String,
        @Query("pageToken") pageToken: String? = null,
    ): DriveFolderPage

    @POST("api/drive/folders/check")
    suspend fun checkFolder(@Body body: DriveFolderCheckRequest): DriveFolderCheck

    @GET("api/libraries/{id}/drive")
    suspend fun library(@Path("id") libraryId: String): DriveLibraryStatus

    @GET("api/libraries/{id}/grants")
    suspend fun grants(@Path("id") libraryId: String): LibraryGrantsResponse

    @PUT("api/libraries/{id}/grants/{username}")
    suspend fun share(@Path("id") libraryId: String, @Path("username") username: String, @Body body: ShareBody): LibraryGrantResponse

    @DELETE("api/libraries/{id}/grants/{userId}")
    suspend fun unshare(@Path("id") libraryId: String, @Path("userId") userId: String): OkResponse

    @POST("api/libraries/{id}/scan")
    suspend fun scan(@Path("id") id: String, @Body body: ScanBody): ScanStartResponse

    /** Owner delete: rows and caches only, never Drive files. The server answers 200 (or 204 on older builds). */
    @DELETE("api/libraries/{id}")
    suspend fun deleteLibrary(@Path("id") id: String)
}

/** `routes/requests.ts` beyond `config` (see [RequestsApi]): search, create, list and the approver actions. */
interface RequestsManageApi {
    @GET("api/requests/search")
    suspend fun search(@Query("q") q: String): RequestSearchResponse

    @POST("api/requests")
    suspend fun create(@Body body: CreateRequestBody): CreateRequestResponse

    @GET("api/requests")
    suspend fun list(
        @Query("mine") mine: Int? = null,
        @Query("status") status: String? = null,
        @Query("limit") limit: Int? = null,
        @Query("cursor") cursor: String? = null,
    ): RequestListResponse

    @POST("api/requests/{id}/approve")
    suspend fun approve(@Path("id") id: String, @Body body: JsonObject = JsonObject(emptyMap())): RequestActionResponse

    @POST("api/requests/{id}/reject")
    suspend fun reject(@Path("id") id: String, @Body body: RejectRequestBody): RequestActionResponse

    @POST("api/requests/{id}/cancel")
    suspend fun cancel(@Path("id") id: String, @Body body: JsonObject = JsonObject(emptyMap())): RequestActionResponse

    @POST("api/requests/{id}/retry")
    suspend fun retry(@Path("id") id: String, @Body body: JsonObject = JsonObject(emptyMap())): RequestActionResponse

    /** Removes SoundBucket's row only (nothing changes in Lidarr). 204. */
    @DELETE("api/requests/{id}")
    suspend fun delete(@Path("id") id: String)
}

fun buildAccountApi(client: OkHttpClient, json: Json = SoundBucketJson): AccountApi = retrofitFor(client, json).create(AccountApi::class.java)
fun buildAdminApi(client: OkHttpClient, json: Json = SoundBucketJson): AdminApi = retrofitFor(client, json).create(AdminApi::class.java)
fun buildUploadsApi(client: OkHttpClient, json: Json = SoundBucketJson): UploadsApi = retrofitFor(client, json).create(UploadsApi::class.java)
fun buildDriveApi(client: OkHttpClient, json: Json = SoundBucketJson): DriveApi = retrofitFor(client, json).create(DriveApi::class.java)
fun buildSharesApi(client: OkHttpClient, json: Json = SoundBucketJson): SharesApi = retrofitFor(client, json).create(SharesApi::class.java)
fun buildPasskeyApi(client: OkHttpClient, json: Json = SoundBucketJson): PasskeyApi = retrofitFor(client, json).create(PasskeyApi::class.java)
fun buildRequestsManageApi(client: OkHttpClient, json: Json = SoundBucketJson): RequestsManageApi =
    retrofitFor(client, json).create(RequestsManageApi::class.java)

/** The client uploads use: the app's, with timeouts that fit a 50 MiB part on a slow link. */
fun OkHttpClient.forUploads(): OkHttpClient = newBuilder()
    .readTimeout(120, java.util.concurrent.TimeUnit.SECONDS)
    .writeTimeout(120, java.util.concurrent.TimeUnit.SECONDS)
    .callTimeout(0, java.util.concurrent.TimeUnit.SECONDS)
    .build()

private fun retrofitFor(client: OkHttpClient, json: Json): Retrofit =
    Retrofit.Builder()
        .baseUrl("https://$PLACEHOLDER_HOST/")
        .client(client)
        .addConverterFactory(json.asConverterFactory("application/json".toMediaType()))
        .build()
