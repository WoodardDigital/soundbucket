package com.woodarddigital.soundbucket.shares

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import com.woodarddigital.soundbucket.core.data.NetworkSharesRepository
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.SessionEvents
import com.woodarddigital.soundbucket.core.network.TokenStore
import com.woodarddigital.soundbucket.core.network.buildOkHttpClient
import com.woodarddigital.soundbucket.core.network.buildSharesApi
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

private object FakeTokens : TokenStore {
    override val hasToken: Flow<Boolean> = flowOf(true)
    override suspend fun token(): String = "tok-1"
    override fun tokenBlocking(): String = "tok-1"
    override suspend fun save(token: String, expiresAt: Long) = Unit
    override suspend fun clear() = Unit
    override fun clearBlocking() = Unit
}

/** The share sheet for a playlist, with the real repository and Retrofit client talking to a MockWebServer. */
@OptIn(ExperimentalCoroutinesApi::class)
class SharePlaylistViewModelTest {
    @get:Rule val tmp = TemporaryFolder()

    private lateinit var server: MockWebServer
    private lateinit var vm: ShareViewModel
    private val limitsJson = """{"limits":{"enabled":true,"minMs":5000,"maxMusicMs":60000,"maxSpokenMs":300000,"ttlDays":30,"maxActive":100,"maxPlaylistTracks":200},"shares":[]}"""
    private val mix = ShareTarget(ShareKind.Playlist, "pl1", "Road trip", "12 songs", 0, "al1", null, trackCount = 12, longestSongMs = 200_000)

    @Before fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server = MockWebServer().apply { start() }
    }

    @After fun tearDown() {
        server.shutdown()
        Dispatchers.resetMain()
    }

    private fun json(body: String, code: Int = 200) =
        server.enqueue(MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body))

    /** Builds the view model over the mock server; the first answer queued is the limits it asks for on start. */
    private fun start(limits: String = limitsJson) {
        json(limits)
        val settings = ClientSettings(PreferenceDataStoreFactory.create(scope = CoroutineScope(Dispatchers.IO + SupervisorJob())) { File(tmp.root, "settings.preferences_pb") })
        runBlocking { settings.setServer(server.url("/")) }
        val api = buildSharesApi(buildOkHttpClient(FakeTokens, settings, SessionEvents()))
        vm = ShareViewModel(NetworkSharesRepository(api, settings), FakePreview(), FakePlayer(), SermonsIsSermon { false }, FakeOnline(), pollMs = 10, maxPolls = 3)
        waitFor { vm.state.value.limits != null }
        server.takeRequest() // GET /api/shares
    }

    private fun waitFor(what: String = "state", cond: () -> Boolean) {
        val end = System.currentTimeMillis() + 5_000
        while (!cond()) {
            check(System.currentTimeMillis() < end) { "timed out waiting for $what" }
            Thread.sleep(10)
        }
    }

    private val created = """{"id":"p1","kind":"playlist","targetId":"pl1","title":"Road trip","subtitle":"12 songs","startMs":0,"endMs":720000,"createdAt":1,"expiresAt":2,"state":"ready","url":"https://sb.example.com/s/tok","path":"/s/tok","trackCount":12}"""

    private fun create(): ShareSheetState {
        vm.open(mix)
        vm.createLink()
        waitFor { vm.state.value.sheet?.phase.let { it != SharePhase.Creating && it != SharePhase.Editing } || vm.state.value.sheet?.error != null }
        return vm.state.value.sheet!!
    }

    @Test fun `playlist sharing is on only when the server gives a cap above zero`() {
        start()
        assertTrue(vm.enabled.value)
        assertTrue(vm.playlistEnabled.value)
    }

    @Test fun `an older server without the cap keeps playlist sharing hidden and the sheet closed`() {
        start("""{"limits":{"enabled":true,"minMs":5000,"maxMusicMs":60000,"maxSpokenMs":300000,"ttlDays":30,"maxActive":100},"shares":[]}""")
        assertTrue(vm.enabled.value)
        assertFalse(vm.playlistEnabled.value)
        vm.open(mix)
        assertNull(vm.state.value.sheet)
    }

    @Test fun `the confirm sheet opens with no range and says the real numbers`() {
        start()
        vm.open(mix)
        val sheet = vm.state.value.sheet!!
        assertTrue(sheet.isPlaylist)
        assertEquals(SharePhase.Editing, sheet.phase)
        val text = sheet.confirmText!!
        assertTrue(text, text.contains("the 12 songs in this playlist"))
        assertTrue(text, text.contains("30 days"))
        assertTrue(text, text.contains("Each song plays for up to 60 seconds."))
    }

    @Test fun `creating sends exactly the kind and the id`() {
        start()
        json(created, 201)
        val sheet = create()
        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/api/shares", req.path)
        val raw = req.body.readUtf8()
        assertEquals("""{"kind":"playlist","id":"pl1"}""", raw)
        assertEquals(setOf("kind", "id"), Json.parseToJsonElement(raw).jsonObject.keys)
        assertEquals(SharePhase.Done, sheet.phase)
        assertEquals("https://sb.example.com/s/tok", sheet.result?.url)
        assertEquals(12, sheet.result?.trackCount)
    }

    @Test fun `a path-only link is made absolute against the server`() {
        start()
        json(created.replace("https://sb.example.com/s/tok", ""), 201)
        val url = create().result!!.url
        assertTrue(url, url.endsWith("/s/tok"))
        assertTrue(url, url.startsWith("http"))
    }

    private fun failWith(status: Int, body: String): String {
        start()
        json(body, status)
        val sheet = create()
        assertEquals(SharePhase.Editing, sheet.phase)
        assertNotNull(sheet.error)
        return sheet.error!!
    }

    @Test fun `too long names the cap from the server`() {
        assertEquals(
            "This playlist has more than 150 songs, which is the most that can be shared.",
            failWith(400, """{"error":{"code":"playlist_too_long","message":"x","maxTracks":150}}"""),
        )
    }

    @Test fun `empty playlist has its own words`() {
        assertEquals(ShareText.PlaylistEmpty, failWith(400, """{"error":{"code":"empty_playlist","message":"x"}}"""))
    }

    @Test fun `playlist sharing off is said plainly`() {
        assertEquals(ShareText.PlaylistDisabled, failWith(403, """{"error":{"code":"playlist_sharing_disabled","message":"x"}}"""))
    }

    @Test fun `a playlist that is gone says so`() {
        assertEquals("That playlist can't be shared any more.", failWith(404, """{"error":{"code":"not_found","message":"x"}}"""))
    }

    @Test fun `the sharing limits still apply to a playlist`() {
        assertTrue(failWith(409, """{"error":{"code":"too_many_shares","message":"x"}}""").contains("too many active links"))
    }

    @Test fun `after an error you can try again and it posts the same body`() {
        start()
        json("""{"error":{"code":"internal_error","message":"x"}}""", 500)
        create()
        server.takeRequest()
        json(created, 201)
        vm.createLink()
        waitFor { vm.state.value.sheet?.phase == SharePhase.Done }
        assertEquals("""{"kind":"playlist","id":"pl1"}""", server.takeRequest().body.readUtf8())
    }

    @Test fun `a clip still posts its range`() {
        start()
        json(created.replace("\"playlist\"", "\"track\"").replace(",\"trackCount\":12", ""), 201)
        vm.open(ShareTarget(ShareKind.Track, "t1", "Song", "Band", 200_000))
        vm.createLink()
        waitFor { vm.state.value.sheet?.phase == SharePhase.Done }
        val body = Json.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject
        assertEquals(setOf("kind", "id", "startMs", "endMs"), body.keys)
    }
}
