package com.woodarddigital.soundbucket.core.player

import android.content.Context
import android.net.Uri
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.woodarddigital.soundbucket.core.database.SoundBucketDatabase
import com.woodarddigital.soundbucket.core.database.entity.DownloadEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileState
import com.woodarddigital.soundbucket.core.database.entity.DownloadMemberEntity
import com.woodarddigital.soundbucket.core.download.DownloadedFiles
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.SessionEvents
import com.woodarddigital.soundbucket.core.network.buildOkHttpClient
import com.woodarddigital.soundbucket.core.network.forPlayback
import java.io.File
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/**
 * A3 wiring end to end: a finished download row in Room -> DownloadedFiles -> [DownloadsLocalMedia] -> the player's data
 * source opens the file itself. No lookup and no request reach the server, and nothing lands in the stream cache.
 */
@UnstableApi
@RunWith(RobolectricTestRunner::class)
class DownloadedPlaybackTest {
    @get:Rule val tmp = TemporaryFolder()
    private val server = MockWebServer()
    private lateinit var db: SoundBucketDatabase
    private lateinit var local: DownloadsLocalMedia
    private lateinit var factory: PlaybackDataSourceFactory
    private val api = FakePlaybackApi()
    private val mp3 = fixture("tone-440.mp3")

    @Before fun setUp() {
        server.start()
        val context = ApplicationProvider.getApplicationContext<Context>()
        db = Room.inMemoryDatabaseBuilder(context, SoundBucketDatabase::class.java).allowMainThreadQueries().build()
        local = DownloadsLocalMedia(DownloadedFiles(db.downloadDao()))
        val settings = ClientSettings(PreferenceDataStoreFactory.create { File(tmp.root, "s.preferences_pb") })
        runBlocking { settings.setServer(server.url("/")) }
        val client = buildOkHttpClient(MemoryTokens("t"), settings, SessionEvents()).forPlayback()
        val resolver = StreamResolver(api, { settings.currentServer() }, isLocal = { local.localFile(it) != null })
        factory = PlaybackDataSourceFactory(client, resolver, local, openStreamCache(context, 10L shl 20, File(tmp.root, "cache")))
    }

    @After fun tearDown() {
        server.shutdown()
        db.close()
    }

    private fun record(key: String, kind: String, owner: String, fileId: String?, file: File, state: String = DownloadFileState.DONE) = runBlocking {
        val dao = db.downloadDao()
        dao.upsert(DownloadEntity("g:$key", kind, owner, "G", addedAt = 1))
        val f = DownloadFileEntity(key, kind, owner, fileId, file.path, "/x", file.length(), file.length(), null, state)
        dao.insertFiles(listOf(f))
        dao.insertMembers(listOf(DownloadMemberEntity("g:$key", key, 0)))
    }

    private fun read(uri: Uri): ByteArray {
        val ds: DataSource = factory.createDataSource()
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

    @Test fun aDownloadedTrackBookFileAndEpisodePlayFromDisk() {
        val file = File(tmp.root, "song").apply { writeBytes(mp3) }
        record("track:t1", "track", "t1", null, file)
        record("book:b1:f1", "book", "b1", "f1", file)
        record("episode:e1", "episode", "e1", null, file)
        assertArrayEquals(mp3, read(MediaRef.Track("t1").uri))
        assertArrayEquals(mp3, read(MediaRef.BookFile("b1", "f1").uri))
        assertArrayEquals(mp3, read(MediaRef.Episode("e1").uri))
        assertEquals(0, server.requestCount)
        assertTrue(api.trackRequests.isEmpty())
        assertTrue(api.itemStreamRequests.isEmpty())
        assertTrue(api.episodeStreamRequests.isEmpty())
    }

    @Test fun theLookupAnswersOnlyForFinishedFilesThatExist() {
        val file = File(tmp.root, "song").apply { writeBytes(mp3) }
        record("track:t1", "track", "t1", null, file)
        record("track:t2", "track", "t2", null, file, state = DownloadFileState.ACTIVE)
        record("track:t3", "track", "t3", null, File(tmp.root, "gone"))
        assertEquals(file, local.localFile(MediaRef.Track("t1")))
        assertNull(local.localFile(MediaRef.Track("t2")))
        assertNull(local.localFile(MediaRef.Track("t3")))
        assertNull(local.localFile(MediaRef.Track("unknown")))
        assertNull(local.localFile(MediaRef.BookFile("b1", "f1")))
    }

    @Test fun lookupsWorkFromTheMainThreadWhichRoomWouldRefuse() {
        val file = File(tmp.root, "song").apply { writeBytes(mp3) }
        record("track:t1", "track", "t1", null, file)
        // Robolectric runs the test body on the main looper thread: the player asks from there to pick a wake mode.
        assertEquals(file, local.localFile(MediaRef.Track("t1")))
    }
}
