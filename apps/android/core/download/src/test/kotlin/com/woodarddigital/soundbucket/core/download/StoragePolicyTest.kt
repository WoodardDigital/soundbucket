package com.woodarddigital.soundbucket.core.download

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import java.io.File
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class StoragePolicyTest {
    @get:Rule val tmp = TemporaryFolder()
    private val gb = 1L shl 30

    @Test fun noCapMeansOnlyTheDiskLimits() {
        assertNull(StoragePolicy.check(5 * gb, 50 * gb, 0, 0, 100 * gb))
        assertEquals(NoRoomReason.DISK, StoragePolicy.check(5 * gb, 0, 0, 0, 5 * gb))
    }

    @Test fun theCapCountsUsedPendingAndWhatIsNeeded() {
        assertNull(StoragePolicy.check(1 * gb, 1 * gb, 1 * gb, 3 * gb, 100 * gb))
        assertEquals(NoRoomReason.CAP, StoragePolicy.check(1 * gb + 1, 1 * gb, 1 * gb, 3 * gb, 100 * gb))
    }

    @Test fun theCapWinsOverTheDiskReason() {
        assertEquals(NoRoomReason.CAP, StoragePolicy.check(10, 100, 0, 105, 0))
    }

    @Test fun unknownFreeSpaceIsNotPlentyButAllowsSmallDownloads() {
        val unknown = FreeSpace.UNKNOWN
        val limit = StoragePolicy.UNKNOWN_SPACE_LIMIT_BYTES
        assertNull(StoragePolicy.check(limit, 0, 0, 0, unknown))
        assertEquals(NoRoomReason.UNKNOWN_SPACE, StoragePolicy.check(limit + 1, 0, 0, 0, unknown))
        // what is already queued counts, so a rule cannot fill the phone one small download at a time
        assertEquals(NoRoomReason.UNKNOWN_SPACE, StoragePolicy.check(100, 0, limit, 0, unknown))
        // the cap still applies first, and nothing to fetch always fits
        assertEquals(NoRoomReason.CAP, StoragePolicy.check(10, 100, 0, 105, unknown))
        assertNull(StoragePolicy.check(0, 0, 10 * gb, 0, unknown))
    }

    @Test fun aQueuedFileStartsWhenSpaceIsUnknownButNotWhenTheDiskIsFull() {
        assertEquals(true, StoragePolicy.fileFits(5 * gb, FreeSpace.UNKNOWN))
        assertEquals(false, StoragePolicy.fileFits(1, StoragePolicy.DISK_RESERVE_BYTES))
        assertEquals(true, StoragePolicy.fileFits(1, StoragePolicy.DISK_RESERVE_BYTES + 1))
        assertEquals(true, StoragePolicy.fileFits(0, 0))
    }

    @Test fun aFailingStatFsReadsAsUnknown() {
        // StatFs throws IllegalArgumentException for a volume it cannot stat (an unmounted card)
        assertEquals(FreeSpace.UNKNOWN, StatFsFreeSpace.freeBytes(tmp.root) { throw IllegalArgumentException("Invalid path") })
        assertEquals(42L, StatFsFreeSpace.freeBytes(tmp.root) { 42L })
    }

    @Test fun theBudgetIsWhatIsLeftUnderTheCap() {
        assertEquals(Long.MAX_VALUE, StoragePolicy.budget(10, 10, 0))
        assertEquals(30, StoragePolicy.budget(50, 20, 100))
        assertEquals(0, StoragePolicy.budget(150, 0, 100))
    }

    @Test fun aFilePathIsSafeAndPartFilesSitBesideIt() = runBlocking {
        val settings = DownloadSettings(PreferenceDataStoreFactory.create { File(tmp.root, "d.preferences_pb") })
        val storage = DownloadStorage(File(tmp.root, "m"), { null }, settings) { 1L }
        assertEquals("books/it_em/f.1", storage.pathFor("book", "it/em", "f.1").relativeTo(File(tmp.root, "m")).path)
        assertEquals("tracks/t1", storage.pathFor("track", "t1", null).relativeTo(File(tmp.root, "m")).path)
        assertEquals("episodes/e1", storage.pathFor("episode", "e1", null).relativeTo(File(tmp.root, "m")).path)
        assertEquals("tracks/t1.part", DownloadStorage.partOf(storage.pathFor("track", "t1", null)).relativeTo(File(tmp.root, "m")).path)
    }

    @Test fun externalStorageIsUsedOnlyWhenChosenAndPresent() = runBlocking {
        val settings = DownloadSettings(PreferenceDataStoreFactory.create { File(tmp.root, "e.preferences_pb") })
        val internal = File(tmp.root, "in")
        val external = File(tmp.root, "ex")
        val storage = DownloadStorage(internal, { external }, settings, 30) { 1L }
        assertEquals(internal, storage.root())
        assertEquals(true, storage.externalAvailable())
        settings.setExternalStorage(true)
        assertEquals(external, storage.root())
        assertEquals(internal, DownloadStorage(internal, { null }, settings, 30) { 1L }.root())
    }

    @Test fun externalStorageIsNeverOfferedOrUsedBelowApi30() = runBlocking {
        val settings = DownloadSettings(PreferenceDataStoreFactory.create { File(tmp.root, "g.preferences_pb") })
        val internal = File(tmp.root, "in")
        val external = File(tmp.root, "ex")
        settings.setExternalStorage(true) // a choice saved before the option was hidden
        for (sdk in listOf(28, 29)) {
            val storage = DownloadStorage(internal, { external }, settings, sdk) { 1L }
            assertEquals(false, storage.externalAvailable())
            assertEquals(internal, storage.root())
            assertEquals(listOf(internal, external), storage.roots()) // still swept and wiped
        }
    }

    @Test fun settingsDefaultToWifiOnlyAndChargingOnly() = runBlocking {
        val s = DownloadSettings(PreferenceDataStoreFactory.create { File(tmp.root, "f.preferences_pb") }).current()
        assertEquals(DownloadSettingsSnapshot(), s)
        assertEquals(true, s.wifiOnly)
        assertEquals(true, s.chargingOnly)
        assertEquals(0L, s.capBytes)
    }
}
