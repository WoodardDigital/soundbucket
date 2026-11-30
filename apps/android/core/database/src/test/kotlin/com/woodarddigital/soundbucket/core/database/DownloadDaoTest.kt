package com.woodarddigital.soundbucket.core.database

import com.woodarddigital.soundbucket.core.database.dao.BookStatus
import com.woodarddigital.soundbucket.core.database.entity.DownloadEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileState
import com.woodarddigital.soundbucket.core.database.entity.DownloadMemberEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import com.woodarddigital.soundbucket.core.database.entity.DownloadTombstoneEntity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DownloadDaoTest : DbTestBase() {
    private val dao get() = db.downloadDao()

    private fun group(id: String, kind: String = "album", podcastId: String? = null) =
        DownloadEntity(id = id, kind = kind, targetId = id.substringAfter(':'), title = id, addedAt = 1, podcastId = podcastId)

    private fun file(owner: String, size: Long = 100, state: String = DownloadFileState.QUEUED, done: Long = 0) = DownloadFileEntity(
        fileKey = DownloadFileEntity.trackKey(owner), kind = "track", ownerId = owner, path = "/tmp/$owner",
        urlPath = "/api/tracks/$owner/download", size = size, bytesDone = done, state = state,
    )

    private suspend fun add(id: String, vararg files: DownloadFileEntity) {
        dao.upsert(group(id))
        dao.insertFiles(files.toList())
        dao.insertMembers(files.mapIndexed { i, f -> DownloadMemberEntity(id, f.fileKey, i) })
    }

    @Test fun recomputeFollowsTheFilesAndCompletesOnlyWhenAllAreDone() = runBlocking {
        add("album:a", file("t1"), file("t2"))
        dao.recompute("album:a", now = 5)
        assertEquals(DownloadState.QUEUED, dao.get("album:a")!!.state)

        dao.updateFile("track:t1", 100, 100, "\"e\"", DownloadFileState.DONE)
        dao.recompute("album:a", now = 6)
        val half = dao.get("album:a")!!
        assertEquals(DownloadState.DOWNLOADING, half.state)
        assertEquals(1, half.doneFiles)
        assertEquals(200, half.totalBytes)
        assertEquals(100, half.doneBytes)
        assertNull(half.finishedAt)

        dao.updateFile("track:t2", 100, 100, null, DownloadFileState.DONE)
        dao.recompute("album:a", now = 7)
        val done = dao.get("album:a")!!
        assertEquals(DownloadState.COMPLETE, done.state)
        assertEquals(7L, done.finishedAt)
    }

    @Test fun aFailedFileMakesTheGroupAnErrorOnceNothingElseIsRunning() = runBlocking {
        add("album:a", file("t1"), file("t2"))
        dao.updateFile("track:t1", 100, 100, null, DownloadFileState.DONE)
        dao.updateFile("track:t2", 10, 100, null, DownloadFileState.ERROR, "download_forbidden")
        dao.recompute("album:a", 1)
        assertEquals(DownloadState.ERROR, dao.get("album:a")!!.state)
    }

    @Test fun aPausedGroupStaysPausedUntilEverythingIsDone() = runBlocking {
        add("album:a", file("t1"))
        dao.setState("album:a", DownloadState.PAUSED, note = "Cancelled")
        dao.recompute("album:a", 1)
        assertEquals(DownloadState.PAUSED, dao.get("album:a")!!.state)
        dao.updateFile("track:t1", 100, 100, null, DownloadFileState.DONE)
        dao.recompute("album:a", 2)
        assertEquals(DownloadState.COMPLETE, dao.get("album:a")!!.state)
    }

    @Test fun aFileSharedByTwoGroupsIsOnlyUnsharedWhenTheOtherGroupIsGone() = runBlocking {
        val shared = file("t1")
        add("album:a", shared, file("t2"))
        add("playlist:p", shared)
        assertEquals(listOf("track:t2"), dao.unsharedFilesOf("album:a").map { it.fileKey })
        assertTrue(dao.unsharedFilesOf("playlist:p").isEmpty())
        dao.deleteGroup("playlist:p")
        assertEquals(setOf("track:t1", "track:t2"), dao.unsharedFilesOf("album:a").map { it.fileKey }.toSet())
        assertEquals(listOf("album:a"), dao.groupsOf("track:t1"))
    }

    @Test fun deletingAGroupDropsItsMembersButNotItsFiles() = runBlocking {
        add("album:a", file("t1"))
        dao.deleteGroup("album:a")
        assertTrue(dao.filesOf("album:a").isEmpty())
        assertEquals("track:t1", dao.file("track:t1")!!.fileKey)
    }

    @Test fun donePathAnswersOnlyForFinishedFiles() = runBlocking {
        add("album:a", file("t1"), file("t2", state = DownloadFileState.DONE))
        // The data source asks from ExoPlayer's loader thread, never the main thread.
        withContext(Dispatchers.IO) {
            assertNull(dao.donePath("track:t1"))
            assertEquals("/tmp/t2", dao.donePath("track:t2"))
        }
    }

    @Test fun usedBytesCountsOnlyDoneFilesAndPendingBytesTheRest() = runBlocking {
        add("album:a", file("t1", size = 100, state = DownloadFileState.DONE), file("t2", size = 300, done = 100))
        assertEquals(100L, dao.usedBytes())
        assertEquals(200L, dao.pendingBytes())
        assertEquals(100L, dao.observeUsedBytes().first())
    }

    @Test fun insertingAFileAgainKeepsTheFinishedOne() = runBlocking {
        add("album:a", file("t1", state = DownloadFileState.DONE))
        dao.insertFiles(listOf(file("t1")))
        assertEquals(DownloadFileState.DONE, dao.file("track:t1")!!.state)
    }

    @Test fun theDownloadedFilterAndLookupsSeeOnlyCompleteGroups() = runBlocking {
        dao.upsert(group("book:b1", "book").copy(state = DownloadState.COMPLETE))
        dao.upsert(group("book:b2", "book").copy(state = DownloadState.DOWNLOADING))
        db.bookDao().upsertBook(book("b1"))
        db.bookDao().upsertBook(book("b2"))
        val rows = db.bookDao().observeList(status = BookStatus.DOWNLOADED).first()
        assertEquals(listOf("b1"), rows.map { it.book.id })
        assertEquals(listOf("b1"), dao.observeDownloadedBookIds().first())
    }

    @Test fun downloadedTracksJoinTheTrackCache() = runBlocking {
        db.trackDao().upsertAll(listOf(track("t1"), track("t2")))
        add("album:a", file("t1", state = DownloadFileState.DONE), file("t2"))
        assertEquals(listOf("t1"), dao.observeDownloadedTracks().first().map { it.id })
        assertEquals(listOf("t1"), dao.observeDownloadedTrackIds().first())
    }

    @Test fun tombstonesAreKeptPerShowAndCleared() = runBlocking {
        dao.upsertTombstone(DownloadTombstoneEntity("episode:e1", "p1", 1))
        dao.upsertTombstone(DownloadTombstoneEntity("episode:e2", "p2", 2))
        assertTrue(dao.isTombstoned("episode:e1"))
        assertEquals(listOf("episode:e1"), dao.tombstonedOfShow("p1"))
        dao.deleteTombstone("episode:e1")
        assertFalse(dao.isTombstoned("episode:e1"))
        dao.clearTombstones()
        assertTrue(dao.tombstonedOfShow("p2").isEmpty())
    }

    @Test fun tombstonesTrimToTheNewest500PerShow() = runBlocking {
        for (i in 1..520) dao.upsertTombstone(DownloadTombstoneEntity("episode:e$i", "p1", i.toLong()))
        dao.trimTombstones("p1")
        val kept = dao.tombstonedOfShow("p1")
        assertEquals(500, kept.size)
        assertFalse("episode:e1" in kept)
        assertTrue("episode:e520" in kept)
    }
}
