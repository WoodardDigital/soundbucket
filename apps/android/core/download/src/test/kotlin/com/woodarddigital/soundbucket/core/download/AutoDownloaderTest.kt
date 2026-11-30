package com.woodarddigital.soundbucket.core.download

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.work.Configuration
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.woodarddigital.soundbucket.core.data.PageInfo
import com.woodarddigital.soundbucket.core.data.PodcastList
import com.woodarddigital.soundbucket.core.data.PodcastsRepository
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.database.SoundBucketDatabase
import com.woodarddigital.soundbucket.core.database.dao.DownloadDao
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileState
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import com.woodarddigital.soundbucket.core.database.entity.DownloadTombstoneEntity
import com.woodarddigital.soundbucket.core.database.entity.ProgressEntity
import com.woodarddigital.soundbucket.core.model.EpisodeDetail
import com.woodarddigital.soundbucket.core.model.EpisodeProgress
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import java.io.File
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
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

private class FakePodcasts : PodcastsRepository {
    val episodes = mutableMapOf<String, List<EpisodeSummary>>()
    var refreshed = 0
    override fun observeEpisodes(podcastId: String, newestFirst: Boolean): Flow<List<EpisodeSummary>> = flowOf(episodes[podcastId].orEmpty())
    override suspend fun refreshEpisodes(podcastId: String, newestFirst: Boolean, force: Boolean): RefreshResult {
        refreshed++
        return RefreshResult.Ok()
    }
    override fun observePodcasts(): Flow<PodcastList> = TODO()
    override suspend fun refreshPodcasts(force: Boolean): RefreshResult = TODO()
    override fun observePodcast(id: String) = TODO()
    override suspend fun refreshPodcast(id: String, force: Boolean): RefreshResult = TODO()
    override fun observeEpisodesPaging(podcastId: String, newestFirst: Boolean): Flow<PageInfo> = TODO()
    override suspend fun loadMoreEpisodes(podcastId: String, newestFirst: Boolean): RefreshResult = TODO()
    override fun observeLatestEpisodes(): Flow<List<EpisodeSummary>> = TODO()
    override fun observeLatestPaging(): Flow<PageInfo> = TODO()
    override suspend fun refreshLatest(force: Boolean): RefreshResult = TODO()
    override suspend fun loadMoreLatest(): RefreshResult = TODO()
    override fun observeEpisode(id: String): Flow<EpisodeDetail?> = TODO()
    override suspend fun refreshEpisode(id: String, force: Boolean): RefreshResult = TODO()
}

@RunWith(RobolectricTestRunner::class)
class AutoDownloaderTest {
    @get:Rule val tmp = TemporaryFolder()
    private lateinit var db: SoundBucketDatabase
    private lateinit var dao: DownloadDao
    private lateinit var settings: DownloadSettings
    private lateinit var auto: AutoDownloader
    private lateinit var manager: DownloadManager
    private val sources = FakeSources()
    private val scheduler = FakeScheduler()
    private val podcasts = FakePodcasts()
    private val time = FixedTime(100L * AutoRulePlanner.DAY_MS)
    private var unmetered = true
    private var free = Long.MAX_VALUE / 2

    @Before fun setUp() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        WorkManagerTestInitHelper.initializeTestWorkManager(
            context, Configuration.Builder().setExecutor(SynchronousExecutor()).setTaskExecutor(SynchronousExecutor()).build(),
        )
        db = memoryDb()
        dao = db.downloadDao()
        settings = DownloadSettings(PreferenceDataStoreFactory.create { File(tmp.root, "d.preferences_pb") })
        val storage = DownloadStorage(File(tmp.root, "media"), { null }, settings) { free }
        manager = DownloadManager(dao, sources, scheduler, storage, settings, time)
        auto = AutoDownloader(dao, db.progressDao(), manager, sources, podcasts, settings, { unmetered }, AutoDownloadScheduler(context, settings), time)
    }

    @After fun tearDown() = db.close()

    private fun ep(id: String, finished: Boolean = false, position: Long = 0, trailer: Boolean = false) = EpisodeSummary(
        id = id, podcastId = "p1", podcastTitle = "Show", libraryId = "l", title = id, canDownload = true,
        type = if (trailer) "trailer" else "full",
        progress = if (finished || position > 0) EpisodeProgress(position, 1000, finished, 1) else null,
    )

    private fun rule(keep: Int = 2, days: Int? = null) =
        AutoRuleEntity("podcast:p1", "podcast", "p1", "Show", keep, days, createdAt = 1)

    private fun planEpisodes(vararg ids: String, size: Long = 100) = ids.forEach { sources.plans["episode:$it"] = PlanResult.Ok(episodePlan(it, "p1", size)) }

    private fun finish(key: String) = runBlocking {
        val f = dao.file(key)!!
        File(f.path).apply { parentFile!!.mkdirs(); writeBytes(ByteArray(f.size.toInt())) }
        dao.updateFile(key, f.size, f.size, null, DownloadFileState.DONE)
        dao.groupsOf(key).forEach { dao.recompute(it, 1) }
    }

    @Test fun aPodcastRuleDownloadsTheNewestNUnplayedAsAutoDownloads() = runBlocking {
        podcasts.episodes["p1"] = listOf(ep("e3"), ep("e2"), ep("e1"))
        planEpisodes("e3", "e2", "e1")
        auto.setRule(rule(keep = 2))
        val r = auto.run(requireUnmetered = true)
        assertEquals(2, r.started)
        assertEquals(setOf("episode:e3", "episode:e2"), dao.all().map { it.id }.toSet())
        assertTrue(dao.all().all { it.auto && it.podcastId == "p1" })
        // rule downloads are background work, not foreground
        assertTrue(scheduler.enqueued.none { it.user })
        assertEquals(1, podcasts.refreshed)
    }

    @Test fun nothingRunsOffWifiForTheForegroundTrigger() = runBlocking {
        podcasts.episodes["p1"] = listOf(ep("e1"))
        planEpisodes("e1")
        auto.setRule(rule())
        unmetered = false
        assertFalse(auto.run(requireUnmetered = true).ran)
        assertTrue(dao.all().isEmpty())
        assertEquals(0, podcasts.refreshed)
        // the periodic job's own constraint already guarantees an unmetered network
        assertTrue(auto.run(requireUnmetered = false).ran)
        assertEquals(1, dao.all().size)
    }

    @Test fun neverReDownloadsWhatTheUserRemovedByHand() = runBlocking {
        podcasts.episodes["p1"] = listOf(ep("e2"), ep("e1"))
        planEpisodes("e2", "e1")
        auto.setRule(rule(keep = 2))
        auto.run(true)
        manager.remove("episode:e2", byUser = true)
        val r = auto.run(true)
        assertEquals(0, r.started)
        assertNull(dao.get("episode:e2"))
        assertEquals(listOf("episode:e1"), dao.all().map { it.id })
    }

    @Test fun aRuleNeverGoesOverTheStorageCap() = runBlocking {
        settings.setCapBytes(150)
        podcasts.episodes["p1"] = listOf(ep("e3"), ep("e2"), ep("e1"))
        planEpisodes("e3", "e2", "e1", size = 100)
        auto.setRule(rule(keep = 3))
        val r = auto.run(true)
        assertEquals(1, r.started)
        assertTrue(r.skippedForSpace >= 1)
        assertEquals(listOf("episode:e3"), dao.all().map { it.id })
        assertTrue(dao.pendingBytes() + dao.usedBytes() <= 150)
    }

    @Test fun newEpisodesReplaceOlderAutoCopiesAndPlayedOnesGoAfterTheirDays() = runBlocking {
        podcasts.episodes["p1"] = listOf(ep("e2"), ep("e1"))
        planEpisodes("e2", "e1")
        auto.setRule(rule(keep = 1, days = 7))
        auto.run(true)
        finish("episode:e2")
        // a newer episode appears: e3 is wanted, e2 (unplayed, auto) falls out of the newest 1
        podcasts.episodes["p1"] = listOf(ep("e3"), ep("e2"), ep("e1"))
        planEpisodes("e3")
        val r = auto.run(true)
        assertEquals(1, r.removed)
        assertNull(dao.get("episode:e2"))
        assertNotNull(dao.get("episode:e3"))
    }

    @Test fun playedAutoCopiesAreDeletedAfterXDaysButNeverAnEpisodeInProgress() = runBlocking {
        podcasts.episodes["p1"] = listOf(ep("e3", finished = true), ep("e2", position = 50), ep("e1", finished = true))
        planEpisodes("e3", "e2", "e1")
        for (id in listOf("e3", "e2", "e1")) {
            sources.plans["episode:$id"] = PlanResult.Ok(episodePlan(id, "p1", 100))
            manager.start("episode", id, userInitiated = false, auto = true)
            finish("episode:$id")
        }
        val now = time.now()
        db.progressDao().upsertIfNewer(ProgressEntity("episode", "e3", 1000, 1000, true, now - 9 * AutoRulePlanner.DAY_MS, 5))
        db.progressDao().upsertIfNewer(ProgressEntity("episode", "e2", 50, 1000, false, null, 5))
        db.progressDao().upsertIfNewer(ProgressEntity("episode", "e1", 1000, 1000, true, now - 2 * AutoRulePlanner.DAY_MS, 5))
        auto.setRule(rule(keep = 1, days = 7))
        auto.run(true)
        assertNull(dao.get("episode:e3"))
        assertNotNull(dao.get("episode:e2"))
        assertNotNull(dao.get("episode:e1"))
    }

    @Test fun theGlobalRemoveFinishedSettingSweepsPlayedCopies() = runBlocking {
        sources.plans["episode:e1"] = PlanResult.Ok(episodePlan("e1", "p1", 100))
        manager.start("episode", "e1")
        finish("episode:e1")
        db.progressDao().upsertIfNewer(ProgressEntity("episode", "e1", 1000, 1000, true, time.now() - 1, 5))
        settings.setRemoveFinished(RemoveFinished.NOW)
        // no rules at all: the sweep still runs
        val r = auto.run(true)
        assertEquals(1, r.removed)
        assertNull(dao.get("episode:e1"))
        assertFalse(dao.isTombstoned("episode:e1"))
    }

    @Test fun aLikedRuleDownloadsLikedSongsOnceAndSkipsAfterTheUserRemovesThem() = runBlocking {
        sources.plans["liked"] = PlanResult.Ok(trackPlan("liked", "liked", "t1", "t2"))
        auto.setRule(AutoRuleEntity("liked", "liked", "liked", "Liked Songs", createdAt = 1))
        assertEquals(1, auto.run(true).started)
        assertTrue(dao.get("liked")!!.auto)
        finish("track:t1"); finish("track:t2")
        // unchanged: nothing to do
        assertEquals(0, auto.run(true).started)
        manager.remove("liked", byUser = true)
        assertEquals(0, auto.run(true).started)
        assertNull(dao.get("liked"))
        // turning the rule off and on again is a fresh start
        auto.setRule(AutoRuleEntity("liked", "liked", "liked", "Liked Songs", createdAt = 2))
        assertEquals(1, auto.run(true).started)
    }

    @Test fun aPlaylistRuleBringsAChangedPlaylistUpToDate() = runBlocking {
        sources.plans["playlist:p9"] = PlanResult.Ok(trackPlan("playlist", "p9", "t1"))
        auto.setRule(AutoRuleEntity("playlist:p9", "playlist", "p9", "Mix", createdAt = 1))
        auto.run(true)
        finish("track:t1")
        sources.plans["playlist:p9"] = PlanResult.Ok(trackPlan("playlist", "p9", "t1", "t2"))
        assertEquals(1, auto.run(true).started)
        assertEquals(setOf("track:t1", "track:t2"), dao.filesOf("playlist:p9").map { it.fileKey }.toSet())
        assertTrue(dao.get("playlist:p9")!!.auto)
    }

    @Test fun aTombstonedEpisodeKeyIsHonouredEvenWithoutARecord() = runBlocking {
        podcasts.episodes["p1"] = listOf(ep("e1"))
        planEpisodes("e1")
        dao.upsertTombstone(DownloadTombstoneEntity("episode:e1", "p1", 1))
        auto.setRule(rule(keep = 1))
        assertEquals(0, auto.run(true).started)
    }

    @Test fun rulesAreStoredAndTheJobExistsOnlyWhileThereAreRules() = runBlocking {
        val wm = androidx.work.WorkManager.getInstance(ApplicationProvider.getApplicationContext<Context>())
        auto.setRule(rule())
        assertEquals(androidx.work.WorkInfo.State.ENQUEUED, wm.getWorkInfosForUniqueWork(AutoDownloadScheduler.UNIQUE_NAME).get().single().state)
        auto.clearRule("podcast:p1")
        assertTrue(dao.rules().isEmpty())
        assertEquals(androidx.work.WorkInfo.State.CANCELLED, wm.getWorkInfosForUniqueWork(AutoDownloadScheduler.UNIQUE_NAME).get().single().state)
    }
}

private fun assertNotNull(v: Any?) = org.junit.Assert.assertNotNull(v)
