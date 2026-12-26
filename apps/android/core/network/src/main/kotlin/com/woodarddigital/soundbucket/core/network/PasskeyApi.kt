package com.woodarddigital.soundbucket.core.network

import com.woodarddigital.soundbucket.core.model.AdminPasskeysRemoved
import com.woodarddigital.soundbucket.core.model.AdminPasskeysResponse
import com.woodarddigital.soundbucket.core.model.ClientErrorReport
import com.woodarddigital.soundbucket.core.model.OkResponse
import com.woodarddigital.soundbucket.core.model.PasskeyLoginRequest
import com.woodarddigital.soundbucket.core.model.PasskeyOptionsResponse
import com.woodarddigital.soundbucket.core.model.PasskeyRegisterRequest
import com.woodarddigital.soundbucket.core.model.PasskeyRenameRequest
import com.woodarddigital.soundbucket.core.model.PasskeyResponse
import com.woodarddigital.soundbucket.core.model.PasskeysListResponse
import com.woodarddigital.soundbucket.core.model.SessionResponse
import com.woodarddigital.soundbucket.core.model.StepUpFields
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import retrofit2.http.Body
import retrofit2.http.DELETE
import retrofit2.http.GET
import retrofit2.http.Headers
import retrofit2.http.PATCH
import retrofit2.http.POST
import retrofit2.http.Path
import retrofit2.http.Url

/**
 * Marks a call as public: [AuthInterceptor] strips this header, sends no bearer token and does not treat a 401 as
 * "signed out". The passkey sign-in answers 401 for a bad passkey or an expired ceremony, which must never end a session
 * that already exists on this device.
 */
const val PUBLIC_CALL_HEADER = "X-SB-Public-Call"
private const val PUBLIC = "$PUBLIC_CALL_HEADER: 1"

/** `routes/passkeys.ts`. Failures throw [ApiException]. */
interface PasskeyApi {
    @Headers(PUBLIC)
    @POST("api/auth/passkey/options")
    suspend fun loginOptions(@Body body: JsonObject = JsonObject(emptyMap())): PasskeyOptionsResponse

    /** 401 `invalid_challenge` (fetch new options) or 401 `invalid_credentials` (any other failure). */
    @Headers(PUBLIC)
    @POST("api/auth/passkey/verify")
    suspend fun loginVerify(@Body body: PasskeyLoginRequest): SessionResponse

    @GET("api/me/passkeys")
    suspend fun list(): PasskeysListResponse

    /** Needs a step-up: `{}` first makes the server answer 403 `step_up_required` with the factors. */
    @POST("api/me/passkeys/options")
    suspend fun registerOptions(@Body body: StepUpFields): PasskeyOptionsResponse

    /** 400 `invalid_challenge` / `passkey_verification_failed`, 409 `passkey_exists` / `passkey_limit`. */
    @POST("api/me/passkeys")
    suspend fun register(@Body body: PasskeyRegisterRequest): PasskeyResponse

    @PATCH("api/me/passkeys/{id}")
    suspend fun rename(@Path("id") id: String, @Body body: PasskeyRenameRequest): PasskeyResponse

    @DELETE("api/me/passkeys/{id}")
    suspend fun remove(@Path("id") id: String): OkResponse

    /** 409 `no_passkeys` when the user has none that works here. */
    @POST("api/me/passkeys/step-up")
    suspend fun stepUpOptions(@Body body: JsonObject = JsonObject(emptyMap())): PasskeyOptionsResponse

    @GET("api/admin/users/{id}/passkeys")
    suspend fun adminList(@Path("id") userId: String): AdminPasskeysResponse

    @DELETE("api/admin/users/{id}/passkeys/{passkeyId}")
    suspend fun adminRemove(@Path("id") userId: String, @Path("passkeyId") passkeyId: String): OkResponse

    @DELETE("api/admin/users/{id}/passkeys")
    suspend fun adminRemoveAll(@Path("id") userId: String): AdminPasskeysRemoved

    /** `https://<rpId>/.well-known/assetlinks.json`, where passkey providers check that this app may use the server's passkeys. */
    @Headers(PUBLIC)
    @GET
    suspend fun assetLinks(@Url url: String): JsonElement

    @POST("api/client-errors")
    suspend fun clientError(@Body body: ClientErrorReport): OkResponse
}
