package com.woodarddigital.soundbucket.core.network

import com.woodarddigital.soundbucket.core.model.ApiErrorEnvelope
import com.woodarddigital.soundbucket.core.model.ErrorCodes
import java.io.IOException
import kotlinx.serialization.json.Json
import okhttp3.Interceptor
import okhttp3.Response

/** Host that Retrofit is built against; [BaseUrlInterceptor] swaps it for the real server. */
const val PLACEHOLDER_HOST = "soundbucket.invalid"

/** Points requests built against the placeholder host at the configured server (and its path prefix). */
class BaseUrlInterceptor(private val settings: ClientSettings) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val req = chain.request()
        if (req.url.host != PLACEHOLDER_HOST) return chain.proceed(req)
        val base = settings.currentServerBlocking() ?: throw ApiException(0, "no_server", "no server configured")
        val prefix = base.encodedPath.trimEnd('/')
        val url = req.url.newBuilder()
            .scheme(base.scheme)
            .host(base.host)
            .port(base.port)
            .encodedPath(prefix + req.url.encodedPath)
            .build()
        return chain.proceed(req.newBuilder().url(url).build())
    }
}

/**
 * Adds `Authorization: Bearer` for requests to our own server only (same scheme, host and port). It never sends the token to another host,
 * such as a presigned bucket URL. A 401 on a request that carried the token clears it and signals sign-out; a 403
 * `mfa_setup_required` signals enrolment. Calls marked with [PUBLIC_CALL_HEADER] get neither.
 */
class AuthInterceptor(
    private val tokens: TokenStore,
    private val settings: ClientSettings,
    private val events: SessionEvents,
    private val json: Json,
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val original = chain.request()
        // A public call (passkey sign-in) carries no token, so its 401 can never sign out an existing session.
        if (original.header(PUBLIC_CALL_HEADER) != null) {
            return chain.proceed(original.newBuilder().removeHeader(PUBLIC_CALL_HEADER).build())
        }
        val req = original
        val server = settings.currentServerBlocking()
        val ours = server != null && req.url.scheme == server.scheme && req.url.host == server.host && req.url.port == server.port
        val token = if (ours) tokens.tokenBlocking() else null
        val sent = if (token != null) req.newBuilder().header("Authorization", "Bearer $token").build() else req
        val res = chain.proceed(sent)
        if (token != null) {
            when (res.code) {
                401 -> {
                    // A newer token may already have replaced the one that failed; only clear our own.
                    if (tokens.tokenBlocking() == token) tokens.clearBlocking()
                    events.emit(SessionEvent.Unauthorized)
                }
                403 -> {
                    val code = runCatching {
                        json.decodeFromString(ApiErrorEnvelope.serializer(), res.peekBody(8192).string()).error.code
                    }.getOrNull()
                    if (code == ErrorCodes.MFA_SETUP_REQUIRED) events.emit(SessionEvent.MfaSetupRequired)
                }
            }
        }
        return res
    }
}

/** Turns non-2xx responses and connection failures into [ApiException]. Outermost, so it sees what Auth saw. */
class ErrorMappingInterceptor(private val json: Json) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val res = try {
            chain.proceed(chain.request())
        } catch (e: ApiException) {
            throw e
        } catch (e: SourceReadException) {
            throw ApiException(0, SOURCE_UNREADABLE, e.message ?: "request body unreadable", cause = e)
        } catch (e: IOException) {
            // OkHttp may wrap what writeTo threw (an async call reports "canceled due to ..." with the cause suppressed).
            val source = generateSequence<Throwable>(e) { it.cause }.take(8).firstOrNull { it is SourceReadException }
                ?: e.suppressed.firstOrNull { it is SourceReadException }
            if (source != null) throw ApiException(0, SOURCE_UNREADABLE, source.message ?: "request body unreadable", cause = source)
            throw ApiException.network(e)
        }
        if (res.isSuccessful) return res
        val body = res.use { runCatching { it.body.string() }.getOrNull() }
        throw ApiException.fromResponse(res.code, body, res.header("Retry-After"), json)
    }
}
