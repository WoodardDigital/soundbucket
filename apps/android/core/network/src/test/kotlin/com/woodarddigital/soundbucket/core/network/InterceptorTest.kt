package com.woodarddigital.soundbucket.core.network

import com.woodarddigital.soundbucket.core.model.LoginRequest
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class InterceptorTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private lateinit var server: MockWebServer
    private lateinit var other: MockWebServer
    private lateinit var tokens: DataStoreTokenStore
    private lateinit var settings: ClientSettings
    private lateinit var events: SessionEvents
    private lateinit var api: SoundBucketApi
    private lateinit var client: okhttp3.OkHttpClient

    @Before
    fun setUp() = runBlocking {
        server = MockWebServer().apply { start() }
        other = MockWebServer().apply { start() }
        tokens = DataStoreTokenStore(testDataStore(File(tmp.root, "session.preferences_pb")), testCipher())
        settings = ClientSettings(testDataStore(File(tmp.root, "settings.preferences_pb")))
        settings.setServer(normalizeServerUrl(server.url("/").toString())!!)
        events = SessionEvents()
        client = buildOkHttpClient(tokens, settings, events)
        api = buildApi(client)
    }

    @After
    fun tearDown() {
        server.shutdown()
        other.shutdown()
    }

    private fun json(code: Int, body: String) =
        MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body)

    /** Starts collecting before the call, because the event flow keeps no replay. */
    private fun collectEvents(): MutableList<SessionEvent> {
        val seen = mutableListOf<SessionEvent>()
        CoroutineScope(Dispatchers.Unconfined).launch { events.events.collect { seen.add(it) } }
        return seen
    }

    private val me = """{"id":"u","username":"a","isAdmin":false,"totpEnabled":false,"mfaSetupRequired":false,"libraries":[]}"""

    @Test
    fun sendsTheBearerTokenToTheServer() = runBlocking {
        tokens.save("tok-1", 1L)
        server.enqueue(json(200, me))
        api.me()
        assertEquals("Bearer tok-1", server.takeRequest().getHeader("Authorization"))
    }

    @Test
    fun sendsNoAuthorizationHeaderWithoutAToken() = runBlocking {
        server.enqueue(json(200, me))
        api.me()
        assertNull(server.takeRequest().getHeader("Authorization"))
    }

    @Test
    fun neverSendsTheTokenToAnotherHost() = runBlocking {
        tokens.save("tok-1", 1L)
        other.enqueue(MockResponse().setBody("ok"))
        client.newCall(Request.Builder().url(other.url("/bucket/file?X-Amz-Signature=abc")).build()).execute().close()
        assertNull(other.takeRequest().getHeader("Authorization"))
    }

    @Test
    fun neverSendsTheTokenOverADifferentSchemeToTheSameHostAndPort() = runBlocking {
        // The configured server is https on this host and port; the request is plain http to the same host and port.
        settings.setServer(okhttp3.HttpUrl.Builder().scheme("https").host(server.hostName).port(server.port).build())
        tokens.save("tok-1", 1L)
        server.enqueue(MockResponse().setBody("ok"))
        client.newCall(Request.Builder().url(server.url("/x")).build()).execute().close()
        assertNull(server.takeRequest().getHeader("Authorization"))
    }

    @Test
    fun a401OnAnAuthenticatedCallClearsTheTokenAndSignalsSignOut() = runBlocking {
        tokens.save("tok-1", 1L)
        server.enqueue(json(401, """{"error":{"code":"unauthorized","message":"no"}}"""))
        val seen = collectEvents()
        val e = runCatching { api.me() }.exceptionOrNull() as ApiException
        assertEquals(401, e.status)
        assertEquals("unauthorized", e.code)
        assertNull(tokens.token())
        assertEquals(listOf(SessionEvent.Unauthorized), seen)
    }

    @Test
    fun a401OnLoginWithoutATokenIsJustWrongCredentials() = runBlocking {
        server.enqueue(json(401, """{"error":{"code":"invalid_credentials","message":"bad"}}"""))
        val seen = collectEvents()
        val e = runCatching { api.login(LoginRequest("a", "b")) }.exceptionOrNull() as ApiException
        assertEquals("invalid_credentials", e.code)
        assertTrue(seen.isEmpty())
    }

    @Test
    fun a403MfaSetupRequiredSignalsEnrolmentAndKeepsTheToken() = runBlocking {
        tokens.save("tok-1", 1L)
        server.enqueue(json(403, """{"error":{"code":"mfa_setup_required","message":"finish 2fa"}}"""))
        val seen = collectEvents()
        val e = runCatching { api.me() }.exceptionOrNull() as ApiException
        assertEquals(403, e.status)
        assertEquals("tok-1", tokens.token())
        assertEquals(listOf(SessionEvent.MfaSetupRequired), seen)
    }

    @Test
    fun requestsKeepAPathPrefixOnTheServerUrl() = runBlocking {
        settings.setServer(normalizeServerUrl(server.url("/music/").toString())!!)
        server.enqueue(json(200, me))
        api.me()
        assertEquals("/music/api/me", server.takeRequest().path)
    }

    @Test
    fun loginBodyCarriesClientDeviceAndDeviceName() = runBlocking {
        server.enqueue(json(200, """{"mfaRequired":true,"challenge":"c1"}"""))
        val r = api.login(LoginRequest("alice", "pw", deviceName = "Pixel 9 (Android)"))
        assertTrue(r.mfaRequired)
        val body = server.takeRequest().body.readUtf8()
        assertTrue(body, body.contains("\"client\":\"device\""))
        assertTrue(body, body.contains("\"deviceName\":\"Pixel 9 (Android)\""))
    }

    @Test
    fun noServerConfiguredFailsClearly() = runBlocking {
        settings.clearServer()
        val e = assertThrows(ApiException::class.java) { runBlocking { api.me() } }
        assertEquals("no_server", e.code)
    }
}
