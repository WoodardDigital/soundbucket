package com.woodarddigital.soundbucket.core.network

import java.io.File
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ErrorMappingTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private fun fromBody(status: Int, body: String?, retry: String? = null) =
        ApiException.fromResponse(status, body, retry, SoundBucketJson)

    @Test
    fun readsTheServersErrorShape() {
        val e = fromBody(400, """{"error":{"code":"invalid_request","message":"password: too short"}}""")
        assertEquals(400, e.status)
        assertEquals("invalid_request", e.code)
        assertEquals("password: too short", e.message)
    }

    @Test
    fun youtubeNotReadyCarriesItsStateAndReason() {
        val e = fromBody(409, """{"error":{"code":"youtube_not_ready","message":"x","state":"failed","reason":"bot_check"}}""")
        assertEquals("youtube_not_ready", e.code)
        assertEquals("failed", e.state)
        assertEquals("bot_check", e.reason)
    }

    @Test
    fun rateLimitedCarriesRetryAfterSeconds() {
        val e = fromBody(429, """{"error":{"code":"rate_limited","message":"slow down"}}""", "120")
        assertEquals("rate_limited", e.code)
        assertEquals(120, e.retryAfterSec)
        assertEquals("Too many attempts. Try again in 2 minutes.", e.userMessage())
    }

    @Test
    fun bodiesThatAreNotTheErrorShapeFallBackToTheStatus() {
        assertEquals("unauthorized", fromBody(401, "<html>nope</html>").code)
        assertEquals("not_found", fromBody(404, null).code)
        assertEquals("internal_error", fromBody(502, "").code)
        assertEquals("http_418", fromBody(418, "{}").code)
    }

    @Test
    fun messagesMatchTheWebApp() {
        fun msg(code: String, ctx: ErrorContext = ErrorContext.Generic, status: Int = 400) =
            ApiException(status, code, "").userMessage(ctx)
        assertEquals("Wrong username or password", msg("invalid_credentials", ErrorContext.Login, 401))
        assertEquals("Wrong password", msg("invalid_credentials", ErrorContext.Password, 403))
        assertEquals("Wrong code. Try again.", msg("invalid_code", ErrorContext.Mfa, 401))
        assertEquals("That sign-in expired. Start again.", msg("invalid_challenge", status = 401))
        assertEquals("This invite is no longer valid.", msg("invite_expired", status = 410))
        assertEquals("The server had a problem. Try again in a moment.", msg("internal_error", status = 500))
        assertEquals("Can't reach the server. Check your connection.", ApiException.network(RuntimeException()).userMessage())
        assertEquals("Something went wrong. Try again.", IllegalStateException().userMessage())
    }

    @Test
    fun unreachableServerIsANetworkError() = runBlocking {
        val server = MockWebServer().apply { start() }
        val settings = ClientSettings(testDataStore(File(tmp.root, "s.preferences_pb")))
        settings.setServer(normalizeServerUrl(server.url("/").toString())!!)
        server.shutdown()
        val api = buildApi(buildOkHttpClient(DataStoreTokenStore(testDataStore(File(tmp.root, "t.preferences_pb")), testCipher()), settings, SessionEvents()))
        val e = runCatching { api.me() }.exceptionOrNull() as ApiException
        assertTrue(e.isNetwork)
        assertEquals(ApiException.NETWORK, e.code)
    }

    @Test
    fun serverUrlsAreNormalised() {
        assertEquals("https://music.example.com", normalizeServerUrl(" music.example.com/ ")!!.asBase())
        assertEquals("http://10.0.2.2:3000", normalizeServerUrl("http://10.0.2.2:3000")!!.asBase())
        assertEquals("https://example.com/sb", normalizeServerUrl("https://example.com/sb/")!!.asBase())
        assertEquals(null, normalizeServerUrl(""))
        assertEquals(null, normalizeServerUrl("https://user:pw@example.com"))
        assertEquals(null, normalizeServerUrl("https://exa mple.com"))
    }

    @Test
    fun releaseBuildsRejectCleartextServers() {
        assertEquals(null, normalizeServerUrl("http://10.0.2.2:3000", allowCleartext = false))
        assertEquals(null, normalizeServerUrl("http://music.example.com", allowCleartext = false))
        assertEquals("https://music.example.com", normalizeServerUrl("music.example.com", allowCleartext = false)!!.asBase())
        assertEquals(true, normalizeServerUrl("http://10.0.2.2:3000", allowCleartext = true)!!.isCleartext())
        assertEquals(false, normalizeServerUrl("https://example.com", allowCleartext = false)!!.isCleartext())
    }
}
