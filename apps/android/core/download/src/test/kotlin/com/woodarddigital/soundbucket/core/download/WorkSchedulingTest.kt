package com.woodarddigital.soundbucket.core.download

import android.content.Context
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.NetworkType
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import java.io.File
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class WorkSchedulingTest {
    @get:Rule val tmp = TemporaryFolder()
    private lateinit var context: Context
    private lateinit var wm: WorkManager
    private lateinit var scheduler: WorkDownloadScheduler

    @Before fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        WorkManagerTestInitHelper.initializeTestWorkManager(
            context,
            Configuration.Builder().setExecutor(SynchronousExecutor()).setTaskExecutor(SynchronousExecutor()).build(),
        )
        wm = WorkManager.getInstance(context)
        scheduler = WorkDownloadScheduler(context)
    }

    private fun infos(key: String) = wm.getWorkInfosForUniqueWork(WorkDownloadScheduler.uniqueName(key)).get()

    @Test fun oneUniqueWorkPerFileAndAnotherEnqueueIsANoOp() {
        scheduler.enqueue("track:t1", userInitiated = true, wifiOnly = true)
        scheduler.enqueue("track:t1", userInitiated = true, wifiOnly = true)
        scheduler.enqueue("track:t2", userInitiated = true, wifiOnly = true)
        assertEquals(1, infos("track:t1").size)
        assertEquals(1, infos("track:t2").size)
    }

    @Test fun wifiOnlyMeansUnmeteredAndStorageMustNotBeLow() {
        scheduler.enqueue("track:t1", userInitiated = true, wifiOnly = true)
        val c = infos("track:t1").single().constraints
        assertEquals(NetworkType.UNMETERED, c.requiredNetworkType)
        assertTrue(c.requiresStorageNotLow())
        assertFalse(c.requiresCharging())
        assertFalse(c.requiresBatteryNotLow())
    }

    @Test fun withTheWifiSettingOffAnyNetworkWillDo() {
        scheduler.enqueue("track:t1", userInitiated = true, wifiOnly = false)
        assertEquals(NetworkType.CONNECTED, infos("track:t1").single().constraints.requiredNetworkType)
    }

    @Test fun replaceSwapsTheConstraintsOfAQueuedFile() {
        scheduler.enqueue("track:t1", userInitiated = true, wifiOnly = true)
        scheduler.enqueue("track:t1", userInitiated = true, wifiOnly = false, replace = true)
        val all = infos("track:t1")
        val live = all.filter { it.state == WorkInfo.State.ENQUEUED || it.state == WorkInfo.State.BLOCKED }
        assertEquals(1, live.size)
        assertEquals(NetworkType.CONNECTED, live.single().constraints.requiredNetworkType)
    }

    @Test fun aUserDownloadIsExpeditedAndAnAutoOneIsNot() {
        scheduler.enqueue("track:t1", userInitiated = true, wifiOnly = true)
        scheduler.enqueue("track:t2", userInitiated = false, wifiOnly = true)
        assertTrue(WorkDownloadScheduler.request("x", true, true).workSpec.expedited)
        assertFalse(WorkDownloadScheduler.request("x", false, true).workSpec.expedited)
        assertTrue(infos("track:t2").single().tags.contains(WorkDownloadScheduler.TAG))
    }

    @Test fun cancelStopsOneAndCancelAllStopsEveryDownload() {
        scheduler.enqueue("track:t1", true, true)
        scheduler.enqueue("track:t2", true, true)
        scheduler.cancel("track:t1")
        assertEquals(WorkInfo.State.CANCELLED, infos("track:t1").single().state)
        scheduler.cancelAll()
        assertEquals(WorkInfo.State.CANCELLED, infos("track:t2").single().state)
    }

    private fun autoScheduler(): Pair<AutoDownloadScheduler, DownloadSettings> {
        val settings = DownloadSettings(PreferenceDataStoreFactory.create { File(tmp.root, "d.preferences_pb") })
        return AutoDownloadScheduler(context, settings) to settings
    }

    @Test fun theRulesJobIsPeriodic12HoursWith4HoursFlexAndOnlyOnUnmeteredWithBatteryNotLowAndCharging() = runBlocking {
        val (auto, _) = autoScheduler()
        auto.reconcile(hasRules = true)
        val info = wm.getWorkInfosForUniqueWork(AutoDownloadScheduler.UNIQUE_NAME).get().single()
        assertEquals(NetworkType.UNMETERED, info.constraints.requiredNetworkType)
        assertTrue(info.constraints.requiresBatteryNotLow())
        assertTrue(info.constraints.requiresCharging())
        assertEquals(TimeUnit.HOURS.toMillis(12), info.periodicityInfo!!.repeatIntervalMillis)
        assertEquals(TimeUnit.HOURS.toMillis(4), info.periodicityInfo!!.flexIntervalMillis)
    }

    @Test fun chargingIsOptionalAndTheJobStaysOneUniqueWork() = runBlocking {
        val (auto, settings) = autoScheduler()
        auto.reconcile(true)
        settings.setChargingOnly(false)
        auto.reconcile(true)
        val infos = wm.getWorkInfosForUniqueWork(AutoDownloadScheduler.UNIQUE_NAME).get()
        assertEquals(1, infos.size)
        assertFalse(infos.single().constraints.requiresCharging())
    }

    @Test fun withNoRulesThereIsNoPeriodicWork() = runBlocking {
        val (auto, _) = autoScheduler()
        auto.reconcile(true)
        auto.reconcile(false)
        assertEquals(WorkInfo.State.CANCELLED, wm.getWorkInfosForUniqueWork(AutoDownloadScheduler.UNIQUE_NAME).get().single().state)
    }
}
