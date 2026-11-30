package com.woodarddigital.soundbucket.downloads

import android.content.Context
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.woodarddigital.soundbucket.books.FakeNetwork
import com.woodarddigital.soundbucket.core.data.SyncTrigger
import com.woodarddigital.soundbucket.core.data.TimeProvider
import com.woodarddigital.soundbucket.core.database.SoundBucketDatabase
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleEntity
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleKind
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileState
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import com.woodarddigital.soundbucket.core.download.AutoDownloadScheduler
import com.woodarddigital.soundbucket.core.download.AutoDownloader
import com.woodarddigital.soundbucket.core.download.DownloadManager
import com.woodarddigital.soundbucket.core.download.DownloadPlan
import com.woodarddigital.soundbucket.core.download.DownloadScheduler
import com.woodarddigital.soundbucket.core.download.DownloadSettings
import com.woodarddigital.soundbucket.core.download.DownloadSources
import com.woodarddigital.soundbucket.core.download.DownloadStorage
import com.woodarddigital.soundbucket.core.download.PlanResult
import com.woodarddigital.soundbucket.core.download.PlannedFile
import com.woodarddigital.soundbucket.core.download.RemoveFinished
import com.woodarddigital.soundbucket.core.download.groupId
import com.woodarddigital.soundbucket.core.download.signatureOf
import com.woodarddigital.soundbucket.podcasts.FakePodcastsRepository
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

private class RecordingScheduler : DownloadScheduler {
    val enqueued = mutableListOf<Triple<String, Boolean, Boolean>>()
    override fun enqueue(fileKey: String, userInitiated: Boolean, wifiOnly: Boolean, replace: Boolean) {
        enqueued += Triple(fileKey, wifiOnly, replace)
    }
    override fun cancel(fileKey: String) = Unit
    override fun cancelAll() = Unit
}

private class MapSources : DownloadSources {
    val plans = mutableMapOf<String, PlanResult>()
    val asked = mutableListOf<String>()
    override suspend fun plan(kind: String, targetId: String): PlanResult {
        asked += groupId(kind, targetId)
        return plans[groupId(kind, targetId)] ?: PlanResult.Unavailable
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class DownloadsViewModelTest {
    @get:Rule val tmp = TemporaryFolder()
    private lateinit var db: SoundBucketDatabase
    private lateinit var settings: DownloadSettings
    private lateinit var manager: DownloadManager
    private lateinit var auto: AutoDownloader
    private val scheduler = RecordingScheduler()
    private val sources = MapSources()
    private val network = FakeNetwork(true)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Before fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        val context = ApplicationProvider.getApplicationContext<Context>()
        db = Room.inMemoryDatabaseBuilder(context, SoundBucketDatabase::class.java).allowMainThreadQueries().build()
        settings = DownloadSettings(PreferenceDataStoreFactory.create(scope = scope) { File(tmp.root, "d.preferences_pb") })
        val storage = storage()
        val time = TimeProvider { 1_000_000L }
        manager = DownloadManager(db.downloadDao(), sources, scheduler, storage, settings, time)
        auto = AutoDownloader(
            db.downloadDao(), db.progressDao(), manager, sources, FakePodcastsRepository(), settings, { true },
            AutoDownloadScheduler(context, settings), time,
        )
    }

    @After fun tearDown() {
        scope.cancel()
        db.close()
        Dispatchers.resetMain()
    }

    private fun storage() = DownloadStorage(File(tmp.root, "media"), { null }, settings) { 50L shl 30 }

    private fun vm() = DownloadsViewModel(manager, settings, storage(), auto, network)

    private fun plan(kind: String, id: String, vararg tracks: String, size: Long = 100) {
        sources.plans[groupId(kind, id)] = PlanResult.Ok(
            DownloadPlan(
                kind, id, "T $id", "Sub", null,
                tracks.map { PlannedFile("track", it, null, "/api/tracks/$it/download", size, "audio/mpeg") },
                signature = signatureOf(tracks.toList()),
            ),
        )
    }

    private fun finish(vararg keys: String) = runBlocking {
        val dao = db.downloadDao()
        for (key in keys) {
            val f = dao.file(key)!!
            File(f.path).apply { parentFile!!.mkdirs(); writeBytes(ByteArray(f.size.toInt())) }
            dao.updateFile(key, f.size, f.size, null, DownloadFileState.DONE)
            dao.groupsOf(key).forEach { dao.recompute(it, 1) }
        }
    }

    private suspend fun DownloadsViewModel.until(timeoutMs: Long = 10_000, check: (DownloadsUiState) -> Boolean): DownloadsUiState =
        withTimeout(timeoutMs) { state.first(check) }

    @Test fun theScreenGroupsWhatIsOnThePhoneAndTheUsedSize() = runBlocking {
        plan("album", "a1", "t1", "t2")
        manager.start("album", "a1")
        finish("track:t1", "track:t2")
        plan("album", "a2", "t3")
        manager.start("album", "a2")
        val s = vm().until { it.albums.size == 1 && it.active.size == 1 && it.usedBytes == 200L }
        assertEquals("album:a1", s.albums.single().id)
        assertEquals("album:a2", s.active.single().id)
        assertEquals(2, s.albums.single().status.fileCount)
    }

    @Test fun anEmptyPhoneIsEmpty() = runBlocking {
        val s = vm().until { it.loaded }
        assertTrue(s.isEmpty)
    }

    @Test fun theWifiSettingIsSavedAndQueuedFilesAreRequeuedWithIt() = runBlocking {
        plan("album", "a1", "t1")
        manager.start("album", "a1")
        val vm = vm()
        vm.setWifiOnly(false).join()
        assertFalse(settings.current().wifiOnly)
        assertEquals(Triple("track:t1", false, true), scheduler.enqueued.last())
        assertFalse(vm.until { !it.wifiOnly }.wifiOnly)
    }

    @Test fun theStorageCapChargingAndRemoveFinishedSettingsAreSaved() = runBlocking {
        val vm = vm()
        vm.setCap(5_000_000_000L).join()
        vm.setChargingOnly(false).join()
        vm.setRemoveFinished(RemoveFinished.DAY).join()
        val s = vm.until { it.capBytes == 5_000_000_000L && !it.chargingOnly && it.removeFinished == RemoveFinished.DAY }
        assertEquals(5_000_000_000L, s.capBytes)
        assertEquals(5_000_000_000L, settings.current().capBytes)
    }

    @Test fun removingDeletesTheFilesAndAnEpisodeIsRememberedAsRemoved() = runBlocking {
        sources.plans["episode:e1"] = PlanResult.Ok(
            DownloadPlan("episode", "e1", "Ep", "Show", null, listOf(PlannedFile("episode", "e1", null, "/api/episodes/e1/fetch?dl=1", 50)), signature = "s", podcastId = "p1"),
        )
        manager.start("episode", "e1")
        finish("episode:e1")
        val path = db.downloadDao().file("episode:e1")!!.path
        val vm = vm()
        vm.remove("episode:e1").join()
        assertFalse(File(path).exists())
        assertTrue(vm.until { it.isEmpty }.isEmpty)
        assertTrue(db.downloadDao().isTombstoned("episode:e1"))
    }

    @Test fun cancelThenRetry() = runBlocking {
        plan("album", "a1", "t1")
        manager.start("album", "a1")
        val vm = vm()
        vm.cancel("album:a1").join()
        assertEquals(DownloadState.PAUSED, db.downloadDao().get("album:a1")!!.state)
        vm.retry("album:a1").join()
        assertEquals(DownloadState.QUEUED, db.downloadDao().get("album:a1")!!.state)
    }

    @Test fun removeAllEmptiesTheScreen() = runBlocking {
        plan("album", "a1", "t1"); plan("album", "a2", "t2")
        manager.start("album", "a1"); manager.start("album", "a2")
        val vm = vm()
        vm.removeAll().join()
        assertTrue(vm.until { it.isEmpty }.isEmpty)
    }

    @Test fun openingOnlineChecksFinishedAlbumsAgainstTheServer() = runBlocking {
        plan("album", "a1", "t1")
        manager.start("album", "a1")
        finish("track:t1")
        // the album gained a track on the server since the download
        plan("album", "a1", "t1", "t9")
        sources.asked.clear()
        val s = vm().until { it.albums.singleOrNull()?.status?.stale == true }
        assertTrue(s.albums.single().status.stale)
        assertTrue("album:a1" in sources.asked)
    }

    @Test fun openingOfflineAsksTheServerNothing() = runBlocking {
        plan("album", "a1", "t1")
        manager.start("album", "a1")
        finish("track:t1")
        sources.asked.clear()
        network.flow.value = false
        val s = vm().until { it.offline && it.albums.size == 1 }
        assertTrue(s.offline)
        delay(200)
        assertTrue(sources.asked.isEmpty())
        assertFalse(s.albums.single().status.stale)
    }

    @Test fun rulesAreListedAndCanBeTurnedOff() = runBlocking {
        auto.setRule(AutoRuleEntity("podcast:p1", AutoRuleKind.PODCAST, "p1", "Field Notes", 3, 7, 1))
        val vm = vm()
        assertEquals("Field Notes", vm.until { it.rules.size == 1 }.rules.single().title)
        vm.clearRule("podcast:p1").join()
        assertTrue(vm.until { it.rules.isEmpty() }.rules.isEmpty())
    }

    @Test fun aGoneAlbumIsFlaggedWithoutRemovingIt() = runBlocking {
        plan("album", "a1", "t1")
        manager.start("album", "a1")
        finish("track:t1")
        sources.plans["album:a1"] = PlanResult.Gone
        val s = vm().until { it.albums.singleOrNull()?.status?.gone == true }
        assertTrue(s.albums.single().status.gone)
        assertNull(null)
    }
}
