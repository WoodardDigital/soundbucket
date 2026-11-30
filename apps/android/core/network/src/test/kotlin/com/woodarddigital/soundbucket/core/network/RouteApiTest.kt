package com.woodarddigital.soundbucket.core.network

import com.woodarddigital.soundbucket.core.model.MusicHomeRow
import com.woodarddigital.soundbucket.core.model.SyncBookmarkOp
import com.woodarddigital.soundbucket.core.model.SyncProgressEntry
import com.woodarddigital.soundbucket.core.model.SyncRequest
import java.io.File
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** Each Retrofit method hits the right path and query, and carries the bearer token. */
class RouteApiTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient

    @Before
    fun setUp() = runBlocking {
        server = MockWebServer().apply { start() }
        val tokens = DataStoreTokenStore(testDataStore(File(tmp.root, "session.preferences_pb")), testCipher())
        val settings = ClientSettings(testDataStore(File(tmp.root, "settings.preferences_pb")))
        settings.setServer(normalizeServerUrl(server.url("/").toString())!!)
        tokens.save("tok-1", 1L)
        client = buildOkHttpClient(tokens, settings, SessionEvents())
    }

    @After
    fun tearDown() = server.shutdown()

    private fun reply(body: String) {
        server.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody(body))
    }

    /** The request the last call made; checks the auth header on the way. */
    private fun taken(): RecordedRequest = server.takeRequest().also {
        assertEquals("Bearer tok-1", it.getHeader("Authorization"))
    }

    private fun RecordedRequest.query(name: String): String? = requestUrl?.queryParameter(name)

    private fun RecordedRequest.queryNames(): Set<String> = requestUrl!!.queryParameterNames

    private val item = """{"id":"b1","libraryId":"l","title":"T"}"""

    @Test
    fun itemsApi() = runBlocking {
        val api = buildItemsApi(client)
        reply("{}")
        api.home()
        assertEquals("/api/home", taken().path)

        reply("""{"items":[],"total":0}""")
        api.items()
        var r = taken()
        assertEquals("/api/items", r.requestUrl!!.encodedPath)
        assertEquals("book", r.query("kind"))
        assertEquals(setOf("kind"), r.queryNames())

        reply("""{"items":[],"total":0}""")
        api.items("book", "lib 1", "dune", "title", "asc", "inprogress", 25, 50)
        r = taken()
        assertEquals("lib 1", r.query("library"))
        assertEquals("dune", r.query("q"))
        assertEquals("title", r.query("sort"))
        assertEquals("asc", r.query("order"))
        assertEquals("inprogress", r.query("status"))
        assertEquals("25", r.query("limit"))
        assertEquals("50", r.query("offset"))

        reply(item)
        assertEquals("b1", api.item("b1").id)
        assertEquals("/api/items/b1", taken().path)

        reply("""{"bookmarks":[]}""")
        api.itemBookmarks("b1")
        assertEquals("/api/items/b1/bookmarks", taken().path)
    }

    @Test
    fun progressApi() = runBlocking {
        val api = buildProgressApi(client)
        reply("""{"progress":[]}""")
        api.progress()
        var r = taken()
        assertEquals("/api/progress", r.path)

        reply("""{"progress":[]}""")
        api.progress(1766000000000)
        assertEquals("1766000000000", taken().query("updatedSince"))

        reply("""{"bookmarks":[]}""")
        api.bookmarks(42)
        r = taken()
        assertEquals("/api/bookmarks", r.requestUrl!!.encodedPath)
        assertEquals("42", r.query("updatedSince"))

        reply("""{"ids":["t1"],"updatedAt":null}""")
        assertEquals(listOf("t1"), api.likeIds().ids)
        assertEquals("/api/likes/ids", taken().path)

        reply("""{"progress":[],"bookmarks":[],"plays":[]}""")
        api.sync(
            SyncRequest(
                progress = listOf(SyncProgressEntry("b1", "book", 1, 2, false, 3, "dev")),
                bookmarks = listOf(SyncBookmarkOp.Delete("bm", 4)),
            ),
        )
        r = taken()
        assertEquals("POST", r.method)
        assertEquals("/api/sync", r.path)
        assertTrue(r.getHeader("Content-Type")!!.startsWith("application/json"))
        val sent = Json.parseToJsonElement(r.body.readUtf8()).jsonObject
        assertEquals(setOf("progress", "bookmarks", "plays"), sent.keys)
        assertTrue(sent["bookmarks"].toString().contains(""""op":"delete""""))
    }

    @Test
    fun musicApi() = runBlocking {
        val api = buildMusicApi(client)
        val track = """{"id":"t","albumId":"a","libraryId":"l","title":"T","albumArtist":{"id":"x","name":"X"}}"""
        val album = """{"id":"a","libraryId":"l","title":"A","albumArtist":{"id":"x","name":"X"}}"""

        reply("""{"albums":[],"total":0}""")
        api.albums(library = "l", artist = "x", q = "blue", sort = "year", order = "desc", limit = 10, offset = 20)
        var r = taken()
        assertEquals("/api/albums", r.requestUrl!!.encodedPath)
        assertEquals(setOf("library", "artist", "q", "sort", "order", "limit", "offset"), r.queryNames())
        assertEquals("year", r.query("sort"))

        reply(album.dropLast(1) + ""","tracks":[$track]}""")
        assertEquals(1, api.album("a").tracks.size)
        assertEquals("/api/albums/a", taken().path)

        reply("""{"artists":[],"total":0}""")
        api.artists(q = "mi", limit = 5)
        r = taken()
        assertEquals("/api/artists", r.requestUrl!!.encodedPath)
        assertEquals(setOf("q", "limit"), r.queryNames())

        reply("""{"artist":{"id":"x","libraryId":"l","name":"X"}}""")
        api.artist("x")
        assertEquals("/api/artists/x", taken().path)

        reply("""{"genres":[]}""")
        api.genres()
        assertEquals("/api/music/genres", taken().path)

        reply("""{"genre":{"id":"g","libraryId":"l","name":"Jazz"},"total":0}""")
        api.genre("g", limit = 50, offset = 100)
        r = taken()
        assertEquals("/api/music/genres/g", r.requestUrl!!.encodedPath)
        assertEquals("50", r.query("limit"))
        assertEquals("100", r.query("offset"))

        reply("""{"tracks":[],"total":0}""")
        api.tracks(sort = "added", order = "desc", limit = 200)
        r = taken()
        assertEquals("/api/tracks", r.requestUrl!!.encodedPath)
        assertEquals(setOf("sort", "order", "limit"), r.queryNames())

        reply("{}")
        api.search("so what", 8)
        r = taken()
        assertEquals("/api/music/search", r.requestUrl!!.encodedPath)
        assertEquals("so what", r.query("q"))
        assertEquals("8", r.query("limit"))

        reply("""{"rows":[{"id":"added","title":"Recently added","items":[]},{"id":"nope","title":"?"}]}""")
        val rows = api.home().rows
        assertEquals(1, rows.size)
        assertTrue(rows[0] is MusicHomeRow.Added)
        assertEquals("/api/music/home", taken().path)

        reply("""{"playlists":[]}""")
        api.playlists(system = 1)
        r = taken()
        assertEquals("/api/playlists", r.requestUrl!!.encodedPath)
        assertEquals("1", r.query("system"))
        assertNull(r.query("trackId"))

        reply("""{"id":"p","name":"P"}""")
        api.playlist("p")
        assertEquals("/api/playlists/p", taken().path)

        reply("{}")
        api.likes(sort = "liked", order = "desc", limit = 50, offset = 0)
        r = taken()
        assertEquals("/api/likes", r.requestUrl!!.encodedPath)
        assertEquals(setOf("sort", "order", "limit", "offset"), r.queryNames())
    }

    @Test
    fun podcastsApi() = runBlocking {
        val api = buildPodcastsApi(client)
        reply("{}")
        api.podcasts(library = "l", followed = true, q = "history", limit = 20, offset = 0)
        var r = taken()
        assertEquals("/api/podcasts", r.requestUrl!!.encodedPath)
        assertEquals("true", r.query("followed"))
        assertEquals(setOf("library", "followed", "q", "limit", "offset"), r.queryNames())

        reply("""{"id":"p1","libraryId":"l","title":"P"}""")
        api.podcast("p1")
        assertEquals("/api/podcasts/p1", taken().path)

        reply("{}")
        api.podcastEpisodes("p1", sort = "oldest", filter = "unplayed", limit = 50, offset = 50)
        r = taken()
        assertEquals("/api/podcasts/p1/episodes", r.requestUrl!!.encodedPath)
        assertEquals("oldest", r.query("sort"))
        assertEquals("unplayed", r.query("filter"))

        reply("{}")
        api.episodes(followed = true, unplayed = false, sort = "newest", limit = 30, offset = 0)
        r = taken()
        assertEquals("/api/episodes", r.requestUrl!!.encodedPath)
        assertEquals("false", r.query("unplayed"))

        reply("""{"id":"e1","podcastId":"p1","libraryId":"l","title":"E"}""")
        api.episode("e1")
        assertEquals("/api/episodes/e1", taken().path)

        reply("{}")
        api.search("hist")
        r = taken()
        assertEquals("/api/podcasts/search", r.requestUrl!!.encodedPath)
        assertEquals(setOf("q"), r.queryNames())
    }

    @Test
    fun requestsApi() = runBlocking {
        reply("""{"enabled":true,"canRequest":false,"mode":"off","remainingToday":null,"maxOpen":3}""")
        val config = buildRequestsApi(client).config()
        assertTrue(config.enabled)
        assertEquals("/api/requests/config", taken().path)
    }

    @Test
    fun failuresThrowApiException() {
        val api = buildPodcastsApi(client)
        server.enqueue(
            MockResponse().setResponseCode(503).setHeader("Content-Type", "application/json")
                .setBody("""{"error":{"code":"podcasts_disabled","message":"off"}}"""),
        )
        val e = assertThrows(ApiException::class.java) { runBlocking { api.podcasts() } }
        assertEquals(503, e.status)
        assertEquals("podcasts_disabled", e.code)

        server.enqueue(MockResponse().setResponseCode(404))
        val missing = assertThrows(ApiException::class.java) { runBlocking { buildRequestsApi(client).config() } }
        assertEquals("not_found", missing.code)
    }

    @Test
    fun coverUrls() {
        assertEquals(
            "https://$PLACEHOLDER_HOST/api/items/a1/cover?size=thumb&v=abc123",
            coverUrl("a1", "abc123", CoverSize.Thumb),
        )
        assertEquals("https://$PLACEHOLDER_HOST/api/items/a1/cover?size=full", coverUrl("a1", null, CoverSize.Full))
        assertEquals("https://$PLACEHOLDER_HOST/api/items/a1/cover?size=full", coverUrl("a1", "", CoverSize.Full))
        assertEquals(
            "https://$PLACEHOLDER_HOST/api/items/a%2F1/cover?size=thumb&v=a%26b",
            coverUrl("a/1", "a&b", CoverSize.Thumb),
        )
    }

    @Test
    fun coverUrlIsRewrittenToTheServerWithAuth() {
        server.enqueue(MockResponse().setBody("img"))
        val url = coverUrl("a1", "h", CoverSize.Thumb)
        client.newCall(okhttp3.Request.Builder().url(url).build()).execute().use { assertEquals(200, it.code) }
        val r = taken()
        assertEquals("/api/items/a1/cover?size=thumb&v=h", r.path)
    }
}
