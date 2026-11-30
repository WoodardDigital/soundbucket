package com.woodarddigital.soundbucket.core.network

import com.woodarddigital.soundbucket.core.model.AcceptInviteRequest
import com.woodarddigital.soundbucket.core.model.InviteStatus
import com.woodarddigital.soundbucket.core.model.LoginRequest
import com.woodarddigital.soundbucket.core.model.LoginResponse
import com.woodarddigital.soundbucket.core.model.MeResponse
import com.woodarddigital.soundbucket.core.model.MfaLoginRequest
import com.woodarddigital.soundbucket.core.model.OkResponse
import com.woodarddigital.soundbucket.core.model.RecoveryCodesResponse
import com.woodarddigital.soundbucket.core.model.ResetPasswordRequest
import com.woodarddigital.soundbucket.core.model.ServerVersion
import com.woodarddigital.soundbucket.core.model.SessionResponse
import com.woodarddigital.soundbucket.core.model.SetupRequest
import com.woodarddigital.soundbucket.core.model.SetupStatus
import com.woodarddigital.soundbucket.core.model.TotpBeginRequest
import com.woodarddigital.soundbucket.core.model.TotpBeginResponse
import com.woodarddigital.soundbucket.core.model.TotpConfirmRequest
import kotlinx.serialization.json.JsonObject
import retrofit2.http.Body
import retrofit2.http.GET
import retrofit2.http.PATCH
import retrofit2.http.POST
import retrofit2.http.Path
import retrofit2.http.Url

/**
 * Auth, setup and account routes (A0). Later phases add one interface per route file next to this one.
 * Failures throw [ApiException].
 */
interface SoundBucketApi {
    /** [url] is absolute: the server is probed before it is saved. */
    @GET
    suspend fun version(@Url url: String): ServerVersion

    @GET
    suspend fun setupStatus(@Url url: String): SetupStatus

    @POST("api/setup")
    suspend fun setup(@Body body: SetupRequest): SessionResponse

    @POST("api/auth/login")
    suspend fun login(@Body body: LoginRequest): LoginResponse

    @POST("api/auth/login/mfa")
    suspend fun loginMfa(@Body body: MfaLoginRequest): SessionResponse

    @POST("api/auth/logout")
    suspend fun logout(): OkResponse

    @GET("api/invites/{code}")
    suspend fun invite(@Path("code") code: String): InviteStatus

    @POST("api/invites/{code}/accept")
    suspend fun acceptInvite(@Path("code") code: String, @Body body: AcceptInviteRequest): SessionResponse

    /** Public. Sets a new password from a reset link; 410 `invalid_reset_token` when the link is bad, used or expired. Does not sign in. */
    @POST("api/password-resets/{token}")
    suspend fun resetPassword(@Path("token") token: String, @Body body: ResetPasswordRequest): OkResponse

    @GET("api/me")
    suspend fun me(): MeResponse

    @POST("api/me/totp/begin")
    suspend fun totpBegin(@Body body: TotpBeginRequest): TotpBeginResponse

    @POST("api/me/totp/confirm")
    suspend fun totpConfirm(@Body body: TotpConfirmRequest): RecoveryCodesResponse

    /** [body] holds the preference keys to change (`musicAutoplay`, ...). Answers `{"preferences": {...}}`. */
    @PATCH("api/me/preferences")
    suspend fun patchPreferences(@Body body: JsonObject): JsonObject
}
