package com.woodarddigital.soundbucket.core.download

import android.content.Context
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.woodarddigital.soundbucket.core.data.SyncTrigger
import com.woodarddigital.soundbucket.core.data.TimeProvider
import com.woodarddigital.soundbucket.core.database.SoundBucketDatabase
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.SessionEvents
import com.woodarddigital.soundbucket.core.network.TokenStore
import com.woodarddigital.soundbucket.core.network.buildOkHttpClient
import com.woodarddigital.soundbucket.core.network.forPlayback
import java.io.File
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockWebServer

class MemoryTokens(private var token: String?) : TokenStore {
    override val hasToken = MutableStateFlow(token != null)
    override suspend fun token() = token
    override fun tokenBlocking() = token
    override suspend fun save(token: String, expiresAt: Long) { this.token = token }
    override suspend fun clear() { token = null }
    override fun clearBlocking() { token = null }
}

/** The app's own client stack (placeholder host, origin-scoped bearer) pointed at [server], minus error mapping. */
fun downloadClient(server: MockWebServer, dir: File): OkHttpClient {
    val settings = ClientSettings(PreferenceDataStoreFactory.create { File(dir, "s.preferences_pb") })
    runBlocking { settings.setServer(server.url("/")) }
    return buildOkHttpClient(MemoryTokens("secret-token"), settings, SessionEvents()).forPlayback()
}

fun memoryDb(): SoundBucketDatabase =
    Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext<Context>(), SoundBucketDatabase::class.java)
        .allowMainThreadQueries()
        .build()

class FakeScheduler : DownloadScheduler {
    data class Call(val key: String, val user: Boolean, val wifi: Boolean, val replace: Boolean)

    val enqueued = mutableListOf<Call>()
    val cancelled = mutableListOf<String>()
    var cancelledAll = false
    override fun enqueue(fileKey: String, userInitiated: Boolean, wifiOnly: Boolean, replace: Boolean) {
        enqueued += Call(fileKey, userInitiated, wifiOnly, replace)
    }
    override fun cancel(fileKey: String) { cancelled += fileKey }
    override fun cancelAll() { cancelledAll = true }
}

class FakeSources : DownloadSources {
    val plans = mutableMapOf<String, PlanResult>()
    val asked = mutableListOf<String>()
    override suspend fun plan(kind: String, targetId: String): PlanResult {
        asked += groupId(kind, targetId)
        return plans[groupId(kind, targetId)] ?: PlanResult.Unavailable
    }
}

class CountingSync : SyncTrigger {
    var requests = 0
    override fun request() { requests++ }
}

class FixedTime(var now: Long = 1_000_000L) : TimeProvider {
    override fun now() = now
}

fun trackPlan(kind: String, target: String, vararg ids: String, size: Long = 100, title: String = target) = DownloadPlan(
    kind = kind, targetId = target, title = title, subtitle = null, coverHash = null,
    files = ids.map { PlannedFile("track", it, null, "/api/tracks/$it/download", size, "audio/mpeg") },
    signature = signatureOf(ids.toList()),
)

fun episodePlan(id: String, podcastId: String = "p1", size: Long = 100, video: Boolean = false) = DownloadPlan(
    kind = "episode", targetId = id, title = "Episode $id", subtitle = "Show", coverHash = null,
    files = listOf(
        PlannedFile("episode", id, null, "/api/episodes/$id/fetch?dl=1" + if (video) "&audio=1" else "", size, null, needsAudioPrep = video),
    ),
    signature = signatureOf(listOf(id)), podcastId = podcastId,
)

fun bookPlan(id: String, vararg files: Pair<String, Long>) = DownloadPlan(
    kind = "book", targetId = id, title = "Book $id", subtitle = "Author", coverHash = null,
    files = files.map { (fid, size) -> PlannedFile("book", id, fid, "/api/items/$id/files/$fid/download", size, "audio/mpeg") },
    signature = signatureOf(files.map { it.first }),
)
