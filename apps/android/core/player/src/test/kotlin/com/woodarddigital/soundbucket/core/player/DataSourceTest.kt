package com.woodarddigital.soundbucket.core.player

import android.content.Context
import android.net.Uri
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import androidx.test.core.app.ApplicationProvider
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.SessionEvents
import com.woodarddigital.soundbucket.core.network.TokenStore
import com.woodarddigital.soundbucket.core.network.buildOkHttpClient
import com.woodarddigital.soundbucket.core.network.forPlayback
import java.io.File
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

class MemoryTokens(private var token: String?) : TokenStore {
    override val hasToken = MutableStateFlow(token != null)
    override suspend fun token() = token
    override fun tokenBlocking() = token
    override suspend fun save(token: String, expiresAt: Long) { this.token = token }
    override suspend fun clear() { token = null }
    override fun clearBlocking() { token = null }
}

fun fixture(name: String): ByteArray = object {}.javaClass.classLoader!!.getResourceAsStream(name)!!.readBytes()

/**
 * Real OkHttp, real MockWebServers: the "server" is the app's origin, the "bucket" is another port on the same host
 * (so only the port tells them apart, as with a presigned URL on a bucket host).
 */
@UnstableApi
@RunWith(RobolectricTestRunner::class)
class DataSourceTest {
    @get:Rule val tmp = TemporaryFolder()
    private val server = MockWebServer()
    private val bucket = MockWebServer()
    private val api = FakePlaybackApi()
    private lateinit var context: Context
    private lateinit var resolver: StreamResolver
    private lateinit var factory: PlaybackDataSourceFactory
    private val mp3 = fixture("tone-440.mp3")

    @Before fun setUp() {
        server.start(); bucket.start()
        context = ApplicationProvider.getApplicationContext()
        val settings = ClientSettings(PreferenceDataStoreFactory.create { File(tmp.root, "s.preferences_pb") })
        runBlocking { settings.setServer(server.url("/")) }
        val client = buildOkHttpClient(MemoryTokens("secret-token"), settings, SessionEvents()).forPlayback()
        resolver = StreamResolver(api, { settings.currentServer() })
        factory = PlaybackDataSourceFactory(client, resolver, EmptyLocalMediaLookup, openStreamCache(context, 10L shl 20, File(tmp.root, "cache")))
    }

    @After fun tearDown() {
        server.shutdown(); bucket.shutdown()
    }

    private fun readAll(ds: DataSource, uri: Uri): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        try {
            ds.open(DataSpec(uri))
            val buf = ByteArray(4096)
            while (true) {
                val n = ds.read(buf, 0, buf.size)
                if (n < 0) break
                out.write(buf, 0, n)
            }
        } finally {
            ds.close()
        }
        return out.toByteArray()
    }

    private fun mp3Response() = MockResponse().setBody(Buffer().write(mp3)).setHeader("Content-Type", "audio/mpeg")

    @Test fun theBearerGoesToTheServersOwnOriginOnly() {
        server.enqueue(mp3Response())
        bucket.enqueue(mp3Response())
        // a Drive library: relative proxy URL; a normal one: a presigned URL on another origin
        api.urlFor = { id -> if (id == "drive") "/api/media/tracks/drive" else bucket.url("/presigned/$id?sig=abc").toString() }
        assertEquals(mp3.size, readAll(factory.createDataSource(), MediaRef.Track("drive").uri).size)
        assertEquals(mp3.size, readAll(factory.createDataSource(), MediaRef.Track("s3").uri).size)

        val own = server.takeRequest()
        val ext = bucket.takeRequest()
        assertEquals("/api/media/tracks/drive", own.path)
        assertEquals("Bearer secret-token", own.getHeader("Authorization"))
        assertEquals("/presigned/s3?sig=abc", ext.path)
        assertNull(ext.getHeader("Authorization"))
    }

    @Test fun theStreamCacheIsKeyedOnTheSbUriSoAReplayCostsNoRequest() {
        bucket.enqueue(mp3Response())
        api.urlFor = { id -> bucket.url("/presigned/$id?sig=1").toString() }
        assertEquals(mp3.size, readAll(factory.createDataSource(), MediaRef.Track("t1").uri).size)
        assertEquals(1, bucket.requestCount)
        assertEquals(1, api.trackRequests.size)

        // a new signature would be a new URL, but the key is sb://track/t1: served from the cache, no lookup, no request
        resolver.clear()
        api.urlFor = { id -> bucket.url("/presigned/$id?sig=2").toString() }
        assertEquals(mp3.size, readAll(factory.createDataSource(), MediaRef.Track("t1").uri).size)
        assertEquals(1, bucket.requestCount)
        assertEquals(1, api.trackRequests.size)
    }

    @Test fun anExpiredUrlSurfacesAs403SoThePlayerCanRefresh() {
        bucket.enqueue(MockResponse().setResponseCode(403))
        api.urlFor = { id -> bucket.url("/presigned/$id").toString() }
        val e = assertThrows(HttpDataSource.InvalidResponseCodeException::class.java) {
            readAll(factory.createDataSource(), MediaRef.Track("t1").uri)
        }
        assertEquals(403, e.responseCode)
    }

    @Test fun anUnavailableTrackKeepsItsType() {
        api.unavailable = setOf("gone")
        assertThrows(TrackUnavailableException::class.java) { readAll(factory.createDataSource(), MediaRef.Track("gone").uri) }
    }

    @Test fun aDownloadedFileIsReadFromDiskWithNoRequestAndNoCacheCopy() {
        val file = File(tmp.root, "t1.mp3").also { it.writeBytes(mp3) }
        val local = LocalMediaLookup { if (it == MediaRef.Track("t1")) file else null }
        val client = buildOkHttpClient(MemoryTokens(null), ClientSettings(PreferenceDataStoreFactory.create { File(tmp.root, "x.preferences_pb") }), SessionEvents())
        val cache = openStreamCache(context, 10L shl 20, File(tmp.root, "cache2"))
        val f = PlaybackDataSourceFactory(client, resolver, local, cache)
        assertEquals(mp3.size, readAll(f.createDataSource(), MediaRef.Track("t1").uri).size)
        assertEquals(0, api.trackRequests.size)
        assertTrue(cache.keys.isEmpty())
    }

    @Test fun aLazyCacheIsOpenedOnlyWhenTheFirstDataSourceIsMadeAndThenOnce() {
        val client = buildOkHttpClient(MemoryTokens(null), ClientSettings(PreferenceDataStoreFactory.create { File(tmp.root, "z.preferences_pb") }), SessionEvents())
        var opened = 0
        val cache by lazy { openStreamCache(context, 10L shl 20, File(tmp.root, "cache4")) }
        // the service builds the factory on the main thread; the cache (a settings read, an index database) must wait
        val f = PlaybackDataSourceFactory.withLazyCache(client, resolver, EmptyLocalMediaLookup) { opened++; cache }
        assertEquals(0, opened)
        f.createDataSource()
        f.createDataSource()
        assertEquals(1, opened)
    }

    @Test fun clearingTheStreamCacheOnSignOutRemovesEveryCachedTrack() {
        val settings = ClientSettings(PreferenceDataStoreFactory.create { File(tmp.root, "y.preferences_pb") })
        runBlocking { settings.setServer(server.url("/")) }
        val client = buildOkHttpClient(MemoryTokens("t"), settings, SessionEvents()).forPlayback()
        val cache = openStreamCache(context, 10L shl 20, File(tmp.root, "cache3"))
        val f = PlaybackDataSourceFactory(client, resolver, EmptyLocalMediaLookup, cache)
        bucket.enqueue(mp3Response())
        api.urlFor = { id -> bucket.url("/presigned/$id").toString() }
        readAll(f.createDataSource(), MediaRef.Track("t1").uri)
        assertTrue(cache.keys.isNotEmpty())
        assertTrue(cache.cacheSpace > 0)

        clearStreamCache(cache)

        assertTrue(cache.keys.isEmpty())
        assertEquals(0L, cache.cacheSpace)
    }
}
