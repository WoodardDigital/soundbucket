package com.woodarddigital.soundbucket.core.download

import android.content.Context
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import com.woodarddigital.soundbucket.core.database.entity.DownloadEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileState
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class DownloadWiperTest {
    @get:Rule val tmp = TemporaryFolder()

    @Test fun signOutDeletesFilesAndPartsInBothLocationsCancelsWorkAndClearsTheMap() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        WorkManagerTestInitHelper.initializeTestWorkManager(
            context,
            Configuration.Builder().setExecutor(SynchronousExecutor()).setTaskExecutor(SynchronousExecutor()).build(),
        )
        val wm = WorkManager.getInstance(context)
        val internal = File(tmp.root, "internal/media")
        val external = File(tmp.root, "external/media")
        val stray = File(tmp.root, "old-location/t9") // a record from an earlier storage setting
        val track = File(internal, "tracks/t1").apply { parentFile!!.mkdirs(); writeText("audio") }
        val trackPart = File(internal, "tracks/t2.part").apply { writeText("half") }
        val book = File(external, "books/b1/f1").apply { parentFile!!.mkdirs(); writeText("audio") }
        val episodePart = File(external, "episodes/e1.part").apply { parentFile!!.mkdirs(); writeText("half") }
        stray.parentFile!!.mkdirs(); stray.writeText("audio")
        val strayPart = DownloadStorage.partOf(stray).apply { writeText("half") }
        val settings = DownloadSettings(PreferenceDataStoreFactory.create { File(tmp.root, "d.preferences_pb") })
        val storage = DownloadStorage(internal, { external }, settings)

        val db = memoryDb()
        val dao = db.downloadDao()
        dao.upsert(DownloadEntity("album:a", "album", "a", "A", addedAt = 1))
        dao.insertFiles(
            listOf(
                DownloadFileEntity("track:t1", "track", "t1", path = track.path, urlPath = "/x", state = DownloadFileState.DONE),
                DownloadFileEntity("track:t9", "track", "t9", path = stray.path, urlPath = "/x", state = DownloadFileState.DONE),
            ),
        )
        val files = DownloadedFiles(dao)
        withContext(Dispatchers.IO) { assertEquals(track, files.track("t1")) } // loads the map
        assertEquals(2, files.knownCount())

        val scheduler = WorkDownloadScheduler(context)
        scheduler.enqueue("track:t5", userInitiated = false, wifiOnly = true)
        val auto = AutoDownloadScheduler(context, settings)
        auto.reconcile(hasRules = true)

        DownloadWiper(scheduler, auto, storage, files, dao).wipe()

        listOf(track, trackPart, book, episodePart, stray, strayPart).forEach { assertFalse("${it.path} survived", it.exists()) }
        assertEquals(0, files.knownCount())
        withContext(Dispatchers.IO) { assertNull(files.track("t1")) }
        val states = wm.getWorkInfosForUniqueWork(WorkDownloadScheduler.uniqueName("track:t5")).get().map { it.state } +
            wm.getWorkInfosForUniqueWork(AutoDownloadScheduler.UNIQUE_NAME).get().map { it.state }
        assertEquals(2, states.size)
        assertTrue(states.all { it == WorkInfo.State.CANCELLED })
        files.close()
        db.close()
    }
}
