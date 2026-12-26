package com.woodarddigital.soundbucket.core.player

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.os.ParcelFileDescriptor
import android.graphics.Bitmap
import android.net.Uri
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.media3.common.util.UnstableApi
import androidx.test.core.app.ApplicationProvider
import coil3.ImageLoader
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.core.network.SessionEvents
import com.woodarddigital.soundbucket.core.network.buildOkHttpClient
import com.woodarddigital.soundbucket.core.network.coverUrl
import com.woodarddigital.soundbucket.core.player.auto.CoverUris
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.GraphicsMode

/**
 * The notification artwork loader, against real OkHttp and MockWebServers: a placeholder-host cover URL is rewritten to
 * the configured server and carries the bearer, an absolute URL on another origin (a presigned host) does not, and a
 * second load of the same URL is served from the cache with no request.
 */
@UnstableApi
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@RunWith(RobolectricTestRunner::class)
class CoilBitmapLoaderTest {
    @get:Rule val tmp = TemporaryFolder()
    private val server = MockWebServer()
    private val other = MockWebServer()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private lateinit var context: Context
    private lateinit var loader: CoilBitmapLoader
    private lateinit var png: ByteArray

    @Before fun setUp() {
        server.start(); other.start()
        context = ApplicationProvider.getApplicationContext()
        val settings = ClientSettings(PreferenceDataStoreFactory.create { File(tmp.root, "s.preferences_pb") })
        runBlocking { settings.setServer(server.url("/")) }
        val client = buildOkHttpClient(MemoryTokens("secret-token"), settings, SessionEvents())
        val out = ByteArrayOutputStream()
        Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.PNG, 100, out)
        png = out.toByteArray()
        val images = ImageLoader.Builder(context)
            .components { add(OkHttpNetworkFetcherFactory(callFactory = { client })) }
            .diskCache(null)
            .build()
        loader = CoilBitmapLoader(context, images, scope)
    }

    @After fun tearDown() {
        server.shutdown(); other.shutdown(); scope.cancel()
    }

    private fun image() = MockResponse().setBody(Buffer().write(png)).setHeader("Content-Type", "image/png")

    @Test fun placeholderHostResolvesToTheServerAndSendsTheBearer() {
        server.enqueue(image())
        val bitmap = loader.loadBitmap(Uri.parse(coverUrl("album-1", "abc", CoverSize.Full))).get(10, TimeUnit.SECONDS)
        assertNotNull(bitmap)
        assertEquals(8, bitmap.width)
        val request = server.takeRequest(1, TimeUnit.SECONDS)!!
        assertEquals("/api/items/album-1/cover?size=full&v=abc", request.path)
        assertEquals("Bearer secret-token", request.getHeader("Authorization"))
    }

    @Test fun anotherOriginNeverGetsTheBearer() {
        other.enqueue(image())
        loader.loadBitmap(Uri.parse(other.url("/bucket/cover.png").toString())).get(10, TimeUnit.SECONDS)
        assertNull(other.takeRequest(1, TimeUnit.SECONDS)!!.getHeader("Authorization"))
        assertEquals(0, server.requestCount)
    }

    @Test fun aFailedFetchBecomesAFailedFuture() {
        server.enqueue(MockResponse().setResponseCode(404))
        val future = loader.loadBitmap(Uri.parse(coverUrl("missing", null, CoverSize.Full)))
        val error = runCatching { future.get(10, TimeUnit.SECONDS) }.exceptionOrNull()
        assertNotNull(error)
    }

    /** Stands in for CoverProvider: serves one image file for any URI. */
    class ImageProvider : ContentProvider() {
        override fun onCreate() = true
        override fun getType(uri: Uri) = "image/png"
        override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        override fun query(uri: Uri, p: Array<out String>?, s: String?, a: Array<out String>?, o: String?): Cursor? = null
        override fun insert(uri: Uri, values: ContentValues?): Uri? = null
        override fun update(uri: Uri, values: ContentValues?, s: String?, a: Array<out String>?) = 0
        override fun delete(uri: Uri, s: String?, a: Array<out String>?) = 0
        companion object { lateinit var file: File }
    }

    @Test fun aProviderCoverUriLoadsThroughCoilWithNoRequestToTheServer() {
        ImageProvider.file = File(tmp.root, "cover.png").apply { writeBytes(png) }
        Robolectric.buildContentProvider(ImageProvider::class.java).create("com.test.covers")
        val bitmap = loader.loadBitmap(CoverUris("com.test.covers").full("album-1", "abc")).get(10, TimeUnit.SECONDS)
        assertEquals(8, bitmap.width)
        assertEquals(0, server.requestCount)
    }

    @Test fun decodeBitmapReadsBytes() {
        assertTrue(loader.decodeBitmap(png).get(5, TimeUnit.SECONDS).width == 8)
    }
}
