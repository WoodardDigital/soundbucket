package com.woodarddigital.soundbucket.core.network

import java.io.File
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** The sharing routes: paths, bodies, the 204 revoke, and the extra fields of an `invalid_range` error. */
class SharesApiTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private lateinit var server: MockWebServer
    private lateinit var api: SharesApi

    @Before
    fun setUp() = runBlocking {
        server = MockWebServer().apply { start() }
        val tokens = DataStoreTokenStore(testDataStore(File(tmp.root, "session.preferences_pb")), testCipher())
        val settings = ClientSettings(testDataStore(File(tmp.root, "settings.preferences_pb")))
        settings.setServer(normalizeServerUrl(server.url("/").toString())!!)
        tokens.save("tok-1", 1L)
        val client: OkHttpClient = buildOkHttpClient(tokens, settings, SessionEvents())
        api = buildSharesApi(client)
    }

    @After
    fun tearDown() = server.shutdown()

    private fun json(body: String, code: Int = 200) {
        server.enqueue(MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body))
    }

    private val share = """{"id":"s1","kind":"track","targetId":"t1","title":"Song","subtitle":"Band","startMs":1000,"endMs":31000,"createdAt":1,"expiresAt":2,"state":"preparing","failure":null,"url":"https://x.example/s/abc","path":"/s/abc","playCount":0,"lastPlayedAt":null,"extra":1}"""

    @Test
    fun listReadsTheLimitsAndTheShares() = runBlocking {
        json("""{"limits":{"enabled":true,"minMs":5000,"maxMusicMs":60000,"maxSpokenMs":300000,"ttlDays":30,"maxActive":100},"shares":[$share]}""")
        val r = api.list()
        val req = server.takeRequest()
        assertEquals("/api/shares", req.path)
        assertEquals("Bearer tok-1", req.getHeader("Authorization"))
        assertTrue(r.limits.enabled)
        assertEquals(300_000L, r.limits.maxSpokenMs)
        assertEquals("s1", r.shares.single().id)
        assertNull(r.shares.single().lastPlayedAt)
    }

    @Test
    fun listWithSharingOffIsStillAnswered() = runBlocking {
        json("""{"limits":{"enabled":false,"minMs":5000,"maxMusicMs":60000,"maxSpokenMs":300000,"ttlDays":30,"maxActive":100},"shares":[]}""")
        val r = api.list()
        assertFalse(r.limits.enabled)
        assertTrue(r.shares.isEmpty())
    }

    @Test
    fun createPostsTheRangeAndReadsAPreparingShare() = runBlocking {
        json(share, 201)
        val s = api.create(com.woodarddigital.soundbucket.core.model.CreateShareRequest("track", "t1", 1000, 31000))
        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/api/shares", req.path)
        val body = Json.parseToJsonElement(req.body.readUtf8()).jsonObject
        assertEquals("track", body["kind"]!!.jsonPrimitive.content)
        assertEquals("t1", body["id"]!!.jsonPrimitive.content)
        assertEquals("1000", body["startMs"]!!.jsonPrimitive.content)
        assertEquals("31000", body["endMs"]!!.jsonPrimitive.content)
        assertEquals("preparing", s.state)
        assertEquals("/s/abc", s.path)
    }

    @Test
    fun getAndRevokeUseTheShareId() = runBlocking {
        json(share)
        api.get("s1")
        assertEquals("/api/shares/s1", server.takeRequest().path)
        server.enqueue(MockResponse().setResponseCode(204))
        api.revoke("s1")
        val del = server.takeRequest()
        assertEquals("DELETE", del.method)
        assertEquals("/api/shares/s1", del.path)
    }

    @Test
    fun adminListSendsOnlyTheFiltersItHas() = runBlocking {
        json("""{"shares":[{"id":"s1","kind":"book","targetId":"b","title":"T","startMs":0,"endMs":60000,"userId":"u1","username":"sam"}],"nextCursor":"c2"}""")
        val r = api.adminList(cursor = "c1", limit = 50)
        val req = server.takeRequest()
        assertEquals("/api/admin/shares?cursor=c1&limit=50", req.path)
        assertEquals("sam", r.shares.single().username)
        assertEquals("c2", r.nextCursor)
    }

    @Test
    fun invalidRangeCarriesTheLimits() = runBlocking {
        json("""{"error":{"code":"invalid_range","message":"too long","maxMs":60000,"minMs":5000}}""", 400)
        val e = runCatching { api.create(com.woodarddigital.soundbucket.core.model.CreateShareRequest("track", "t1", 0, 90000)) }.exceptionOrNull() as ApiException
        assertEquals(400, e.status)
        assertEquals("invalid_range", e.code)
        assertEquals(60_000L, e.maxMs)
        assertEquals(5_000L, e.minMs)
    }

    @Test
    fun otherSharingErrorsKeepTheirCode() = runBlocking {
        json("""{"error":{"code":"too_many_shares","message":"x"}}""", 409)
        assertEquals("too_many_shares", assertThrows(ApiException::class.java) { runBlocking { api.list() } }.code)
        json("""{"error":{"code":"sharing_disabled","message":"x"}}""", 403)
        assertEquals("sharing_disabled", assertThrows(ApiException::class.java) { runBlocking { api.list() } }.code)
        server.enqueue(MockResponse().setResponseCode(503).setHeader("Retry-After", "5").setHeader("Content-Type", "application/json").setBody("""{"error":{"code":"share_busy","message":"x"}}"""))
        val busy = assertThrows(ApiException::class.java) { runBlocking { api.list() } }
        assertEquals("share_busy", busy.code)
        assertEquals(5, busy.retryAfterSec)
    }

    @Test
    fun aPlaylistCreateSendsOnlyKindAndId() = runBlocking {
        json("""{"id":"p1","kind":"playlist","targetId":"pl1","title":"Mix","subtitle":"2 songs","startMs":0,"endMs":120000,"state":"ready","url":"https://x.example/s/t","path":"/s/t","trackCount":2}""", 201)
        val s = api.create(com.woodarddigital.soundbucket.core.model.CreateShareRequest("playlist", "pl1"))
        val raw = server.takeRequest().body.readUtf8()
        assertEquals("""{"kind":"playlist","id":"pl1"}""", raw)
        assertEquals(2, s.trackCount)
        assertEquals("ready", s.state)
    }

    @Test
    fun theNewPlaylistErrorsKeepTheirCodes() = runBlocking {
        val req = com.woodarddigital.soundbucket.core.model.CreateShareRequest("playlist", "pl1")
        json("""{"error":{"code":"playlist_too_long","message":"x","maxTracks":200}}""", 400)
        val long = assertThrows(ApiException::class.java) { runBlocking { api.create(req) } }
        assertEquals("playlist_too_long", long.code)
        assertEquals(200, long.maxTracks)
        json("""{"error":{"code":"empty_playlist","message":"x"}}""", 400)
        assertEquals("empty_playlist", assertThrows(ApiException::class.java) { runBlocking { api.create(req) } }.code)
        json("""{"error":{"code":"playlist_sharing_disabled","message":"x"}}""", 403)
        assertEquals("playlist_sharing_disabled", assertThrows(ApiException::class.java) { runBlocking { api.create(req) } }.code)
    }
}
