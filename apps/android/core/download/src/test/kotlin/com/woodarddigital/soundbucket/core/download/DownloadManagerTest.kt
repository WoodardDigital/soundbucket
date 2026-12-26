package com.woodarddigital.soundbucket.core.download

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import com.woodarddigital.soundbucket.core.database.SoundBucketDatabase
import com.woodarddigital.soundbucket.core.database.dao.DownloadDao
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileState
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import java.io.File
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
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

@RunWith(RobolectricTestRunner::class)
class DownloadManagerTest {
    @get:Rule val tmp = TemporaryFolder()
    private lateinit var db: SoundBucketDatabase
    private lateinit var dao: DownloadDao
    private lateinit var manager: DownloadManager
    private lateinit var settings: DownloadSettings
    private val scheduler = FakeScheduler()
    private val sources = FakeSources()
    private var free = Long.MAX_VALUE / 2

    @Before fun setUp() {
        db = memoryDb()
        dao = db.downloadDao()
        settings = DownloadSettings(PreferenceDataStoreFactory.create { File(tmp.root, "d.preferences_pb") })
        val storage = DownloadStorage(File(tmp.root, "media"), { null }, settings) { free }
        manager = DownloadManager(dao, sources, scheduler, storage, settings, FixedTime())
    }

    @After fun tearDown() = db.close()

    private fun plan(p: DownloadPlan) { sources.plans[groupId(p.kind, p.targetId)] = PlanResult.Ok(p) }

    private fun start(kind: String, id: String, userInitiated: Boolean = true, auto: Boolean = false) =
        runBlocking { manager.start(kind, id, userInitiated, auto) }

    /** Pretends the worker finished [key]: writes the file and marks it done. */
    private fun finish(key: String) = runBlocking {
        val f = dao.file(key)!!
        File(f.path).apply { parentFile!!.mkdirs(); writeBytes(ByteArray(f.size.toInt())) }
        dao.updateFile(key, f.size, f.size, null, DownloadFileState.DONE)
        dao.groupsOf(key).forEach { dao.recompute(it, 1) }
    }

    @Test fun startingRecordsTheGroupAndItsFilesAndQueuesOneWorkerPerFile() = runBlocking {
        plan(trackPlan("album", "a1", "t1", "t2"))
        assertEquals(StartResult.Started, start("album", "a1"))
        val g = dao.get("album:a1")!!
        assertEquals(DownloadState.QUEUED, g.state)
        assertEquals(2, g.fileCount)
        assertEquals(200, g.totalBytes)
        assertEquals(listOf("track:t1", "track:t2"), scheduler.enqueued.map { it.key })
        // Wi-Fi only is the default; a user's download is a foreground one
        assertTrue(scheduler.enqueued.all { it.wifi && it.user && !it.replace })
        assertTrue(dao.file("track:t1")!!.path.endsWith("/media/tracks/t1"))
    }

    @Test fun theWifiSettingGoesToTheScheduler() = runBlocking {
        settings.setWifiOnly(false)
        plan(trackPlan("album", "a1", "t1"))
        start("album", "a1")
        assertFalse(scheduler.enqueued.single().wifi)
    }

    @Test fun startingAgainIsAskedAboutNotRepeated() = runBlocking {
        plan(trackPlan("album", "a1", "t1"))
        start("album", "a1")
        assertEquals(StartResult.AlreadyRunning, start("album", "a1"))
        finish("track:t1")
        assertEquals(StartResult.AlreadyDownloaded, start("album", "a1"))
        assertEquals(1, scheduler.enqueued.size)
    }

    @Test fun canDownloadGatesTheStart() = runBlocking {
        sources.plans["album:a1"] = PlanResult.Forbidden
        assertEquals(StartResult.NotAllowed, start("album", "a1"))
        assertNull(dao.get("album:a1"))
        assertTrue(scheduler.enqueued.isEmpty())
    }

    @Test fun nothingCachedMeansUnavailable() = runBlocking {
        assertEquals(StartResult.Unavailable, start("album", "nope"))
    }

    @Test fun theStorageCapStopsADownloadThatWouldGoOver() = runBlocking {
        settings.setCapBytes(250)
        plan(trackPlan("album", "a1", "t1", "t2"))
        assertEquals(StartResult.Started, start("album", "a1"))
        plan(trackPlan("album", "a2", "t3", "t4"))
        // 200 queued is already spoken for: 200 more would pass the 250 cap
        assertEquals(StartResult.NoRoom(NoRoomReason.CAP), start("album", "a2"))
        assertNull(dao.get("album:a2"))
    }

    @Test fun aFullDiskStopsADownload() = runBlocking {
        free = 10
        plan(trackPlan("album", "a1", "t1"))
        assertEquals(StartResult.NoRoom(NoRoomReason.DISK), start("album", "a1"))
    }

    @Test fun unknownFreeSpaceLetsASmallDownloadStartButRefusesALargeOne() = runBlocking {
        free = FreeSpace.UNKNOWN
        plan(trackPlan("album", "a1", "t1", "t2"))
        assertEquals(StartResult.Started, start("album", "a1"))
        plan(trackPlan("album", "big", "t3", size = StoragePolicy.UNKNOWN_SPACE_LIMIT_BYTES))
        assertEquals(StartResult.NoRoom(NoRoomReason.UNKNOWN_SPACE), start("album", "big"))
        assertNull(dao.get("album:big"))
    }

    @Test fun anAlbumAndAPlaylistShareASongsFile() = runBlocking {
        plan(trackPlan("album", "a1", "t1", "t2"))
        plan(trackPlan("playlist", "p1", "t2", "t3"))
        start("album", "a1")
        finish("track:t1"); finish("track:t2")
        start("playlist", "p1")
        // t2 is on disk already: only t3 needs a worker
        assertEquals(listOf("track:t1", "track:t2", "track:t3"), scheduler.enqueued.map { it.key }.sorted())
        assertEquals(1, scheduler.enqueued.count { it.key == "track:t3" })
        assertEquals(1, scheduler.enqueued.count { it.key == "track:t2" }.coerceAtMost(1))

        manager.remove("album:a1")
        assertNull(dao.file("track:t1"))
        assertFalse(File(tmp.root, "media/tracks/t1").exists())
        // t2 belongs to the playlist too, so it stays
        assertTrue(File(tmp.root, "media/tracks/t2").exists())
        assertEquals("track:t2", dao.file("track:t2")!!.fileKey)

        manager.remove("playlist:p1")
        assertNull(dao.file("track:t2"))
        assertFalse(File(tmp.root, "media/tracks/t2").exists())
    }

    @Test fun removingAnEpisodeByHandWritesATombstoneButARuleCleanupDoesNot() = runBlocking {
        plan(episodePlan("e1", "p1")); plan(episodePlan("e2", "p1"))
        start("episode", "e1"); start("episode", "e2")
        manager.remove("episode:e1", byUser = true)
        manager.remove("episode:e2", byUser = false)
        assertTrue(dao.isTombstoned("episode:e1"))
        assertFalse(dao.isTombstoned("episode:e2"))
        assertEquals(listOf("episode:e1"), dao.tombstonedOfShow("p1"))
    }

    @Test fun aManualDownloadLiftsTheTombstone() = runBlocking {
        plan(episodePlan("e1", "p1"))
        start("episode", "e1")
        manager.remove("episode:e1")
        assertTrue(dao.isTombstoned("episode:e1"))
        start("episode", "e1")
        assertFalse(dao.isTombstoned("episode:e1"))
    }

    @Test fun removingLikedKeepsItRemovedOnlyWhenARuleExists() = runBlocking {
        plan(trackPlan("liked", "liked", "t1"))
        start("liked", "liked")
        manager.remove("liked")
        assertFalse(dao.isTombstoned("liked"))
        start("liked", "liked")
        dao.upsertRule(AutoRuleEntity("liked", "liked", "liked", "Liked", createdAt = 1))
        manager.remove("liked")
        assertTrue(dao.isTombstoned("liked"))
    }

    @Test fun cancelPausesAndKeepsFinishedFilesRetryQueuesTheRest() = runBlocking {
        plan(trackPlan("album", "a1", "t1", "t2"))
        start("album", "a1")
        finish("track:t1")
        manager.cancel("album:a1")
        assertEquals(DownloadState.PAUSED, dao.get("album:a1")!!.state)
        assertEquals(listOf("track:t2"), scheduler.cancelled)
        assertEquals(DownloadFileState.DONE, dao.file("track:t1")!!.state)

        manager.retry("album:a1")
        val last = scheduler.enqueued.last()
        assertEquals("track:t2", last.key)
        assertTrue(last.replace)
        assertEquals(DownloadState.DOWNLOADING, dao.get("album:a1")!!.state)
    }

    @Test fun retryAfterAnErrorClearsTheErrorAndRequeuesTheFailedFile() = runBlocking {
        plan(trackPlan("album", "a1", "t1"))
        start("album", "a1")
        dao.updateFile("track:t1", 0, 0, null, DownloadFileState.ERROR, "network")
        dao.setError("album:a1", "Download failed, tap to retry", "network")
        dao.recompute("album:a1", 1)
        assertEquals(DownloadState.ERROR, dao.get("album:a1")!!.state)
        manager.retry("album:a1")
        val g = dao.get("album:a1")!!
        assertEquals(DownloadState.QUEUED, g.state)
        assertNull(g.error)
        assertEquals(DownloadFileState.QUEUED, dao.file("track:t1")!!.state)
    }

    @Test fun updateAddsNewTracksAndDropsRemovedOnes() = runBlocking {
        plan(trackPlan("album", "a1", "t1", "t2"))
        start("album", "a1")
        finish("track:t1"); finish("track:t2")
        plan(trackPlan("album", "a1", "t2", "t3"))
        assertEquals(StartResult.Started, manager.update("album:a1"))
        assertNull(dao.file("track:t1"))
        assertFalse(File(tmp.root, "media/tracks/t1").exists())
        assertEquals(setOf("track:t2", "track:t3"), dao.filesOf("album:a1").map { it.fileKey }.toSet())
        assertEquals(1, scheduler.enqueued.count { it.key == "track:t3" })
    }

    @Test fun freshnessChecksMarkStaleAndGone() = runBlocking {
        plan(trackPlan("album", "a1", "t1"))
        start("album", "a1")
        finish("track:t1")
        manager.checkFreshness("album:a1")
        assertFalse(dao.get("album:a1")!!.stale)
        plan(trackPlan("album", "a1", "t1", "t9"))
        manager.checkFreshness("album:a1")
        assertTrue(dao.get("album:a1")!!.stale)
        sources.plans["album:a1"] = PlanResult.Gone
        manager.checkFreshness("album:a1")
        assertTrue(dao.get("album:a1")!!.gone)
    }

    @Test fun reconcileTurnsAVanishedFileIntoAnErrorAndSweepsStrayFiles() = runBlocking {
        plan(trackPlan("album", "a1", "t1"))
        start("album", "a1")
        finish("track:t1")
        val stray = File(tmp.root, "media/tracks/stray").apply { parentFile!!.mkdirs(); writeText("x") }
        File(dao.file("track:t1")!!.path).delete()
        manager.reconcile()
        assertFalse(stray.exists())
        val g = dao.get("album:a1")!!
        assertEquals(DownloadState.ERROR, g.state)
        assertEquals("missing", g.errorCode)
    }

    @Test fun applyingConstraintsRequeuesQueuedFilesWithTheNewSetting() = runBlocking {
        plan(trackPlan("album", "a1", "t1"))
        start("album", "a1")
        settings.setWifiOnly(false)
        manager.applyConstraints()
        val last = scheduler.enqueued.last()
        assertFalse(last.wifi)
        assertTrue(last.replace)
    }

    @Test fun removeAllClearsEverything() = runBlocking {
        plan(trackPlan("album", "a1", "t1")); plan(episodePlan("e1"))
        start("album", "a1"); start("episode", "e1")
        finish("track:t1")
        manager.removeAll()
        assertTrue(dao.all().isEmpty())
        assertTrue(scheduler.cancelledAll)
        assertFalse(File(tmp.root, "media").exists())
    }

    @Test fun statusFollowsTheRecord() = runBlocking {
        plan(trackPlan("album", "a1", "t1"))
        assertEquals(DlPhase.None, manager.status("album", "a1").first().phase)
        start("album", "a1")
        assertEquals(DlPhase.Queued, manager.status("album", "a1").first().phase)
        finish("track:t1")
        val s = manager.status("album", "a1").first()
        assertEquals(DlPhase.Complete, s.phase)
        assertEquals(100, s.percent)
    }
}
