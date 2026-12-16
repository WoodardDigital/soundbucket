package com.woodarddigital.soundbucket.core.data

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.woodarddigital.soundbucket.core.database.SoundBucketDatabase
import com.woodarddigital.soundbucket.core.network.ErrorMappingInterceptor
import com.woodarddigital.soundbucket.core.network.ItemsApi
import com.woodarddigital.soundbucket.core.network.MusicApi
import com.woodarddigital.soundbucket.core.network.PodcastsApi
import com.woodarddigital.soundbucket.core.network.ProgressApi
import com.woodarddigital.soundbucket.core.network.RequestsApi
import com.woodarddigital.soundbucket.core.network.ServerClock
import com.woodarddigital.soundbucket.core.network.SermonsApi
import com.woodarddigital.soundbucket.core.network.SkipApi
import com.woodarddigital.soundbucket.core.network.SoundBucketApi
import com.woodarddigital.soundbucket.core.network.YoutubeApi
import com.woodarddigital.soundbucket.core.network.SoundBucketJson
import java.util.concurrent.CopyOnWriteArrayList
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Before
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory

class FakeTime(var now: Long = 1_000_000L) : TimeProvider {
    override fun now(): Long = now
    fun advance(ms: Long) {
        now += ms
    }
}

class FakeTrigger : SyncTrigger {
    var requests = 0
    override fun request() {
        requests++
    }
}

class RecordingLogger : SyncLogger {
    val lines = CopyOnWriteArrayList<String>()
    override fun log(message: String) {
        lines += message
    }
}

/**
 * In-memory Room, a MockWebServer behind the real Retrofit interfaces (through the production error mapping), and a
 * fake clock. Tests set [handler] to answer requests; every request is recorded in [requests].
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
abstract class DataTestBase {
    protected lateinit var db: SoundBucketDatabase
    protected lateinit var server: MockWebServer
    protected val requests = CopyOnWriteArrayList<RecordedRequest>()
    protected val time = FakeTime()

    /** Path -> answer. Unknown paths are 404 (the default [handler] consults this). */
    protected val routes = java.util.concurrent.ConcurrentHashMap<String, (RecordedRequest) -> MockResponse>()

    /** Answers a request; the default serves [routes]. */
    @Volatile
    protected var handler: (RecordedRequest) -> MockResponse = { r ->
        routes[r.requestUrl!!.encodedPath]?.invoke(r) ?: MockResponse().setResponseCode(404)
    }

    private lateinit var retrofit: Retrofit

    protected val progressApi: ProgressApi by lazy { retrofit.create(ProgressApi::class.java) }
    protected val itemsApi: ItemsApi by lazy { retrofit.create(ItemsApi::class.java) }
    protected val sermonsApi: SermonsApi by lazy { retrofit.create(SermonsApi::class.java) }
    protected val musicApi: MusicApi by lazy { retrofit.create(MusicApi::class.java) }
    protected val podcastsApi: PodcastsApi by lazy { retrofit.create(PodcastsApi::class.java) }
    protected val requestsApi: RequestsApi by lazy { retrofit.create(RequestsApi::class.java) }
    protected val skipApi: SkipApi by lazy { retrofit.create(SkipApi::class.java) }
    protected val youtubeApi: YoutubeApi by lazy { retrofit.create(YoutubeApi::class.java) }
    protected val authApi: SoundBucketApi by lazy { retrofit.create(SoundBucketApi::class.java) }

    @Before
    fun openDb() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        db = Room.inMemoryDatabaseBuilder(context, SoundBucketDatabase::class.java).build()
        server = MockWebServer().apply {
            dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    requests += request
                    return handler(request)
                }
            }
            start()
        }
        val client = OkHttpClient.Builder().addInterceptor(ErrorMappingInterceptor(SoundBucketJson)).build()
        retrofit = Retrofit.Builder()
            .baseUrl(server.url("/"))
            .client(client)
            .addConverterFactory(SoundBucketJson.asConverterFactory("application/json".toMediaType()))
            .build()
    }

    @After
    fun closeDb() {
        db.close()
        server.shutdown()
    }

    protected fun json(body: String, code: Int = 200): MockResponse =
        MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body)

    protected fun error(code: Int, errorCode: String, retryAfter: Int? = null): MockResponse =
        json("""{"error":{"code":"$errorCode","message":"$errorCode"}}""", code).also {
            if (retryAfter != null) it.setHeader("Retry-After", retryAfter.toString())
        }

    protected fun requestsTo(path: String) = requests.filter { it.requestUrl!!.encodedPath == path }

    internal fun cache() = CacheGate(db.cacheMetaDao(), db.syncStateDao(), time)
    protected fun clock(offsetMs: Long = 0) = ServerClock { time.now() }.also { if (offsetMs != 0L) it.observe(time.now() + offsetMs) }
}

/** Stands in for the op flusher where a test is about something else. */
object NoOpFlusher : OpFlusher {
    override suspend fun flush(): OpFlushResult = OpFlushResult.Idle
}
