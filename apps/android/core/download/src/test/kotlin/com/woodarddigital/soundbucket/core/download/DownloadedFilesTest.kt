package com.woodarddigital.soundbucket.core.download

import com.woodarddigital.soundbucket.core.database.entity.DownloadEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileState
import com.woodarddigital.soundbucket.core.database.entity.DownloadMemberEntity
import java.io.File
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class DownloadedFilesTest {
    @get:Rule val tmp = TemporaryFolder()

    @Test fun onlyFinishedFilesThatReallyExistAreFound() = runBlocking {
        val db = memoryDb()
        val dao = db.downloadDao()
        val done = File(tmp.root, "t1").apply { writeText("x") }
        val missing = File(tmp.root, "t2")
        val queued = File(tmp.root, "t3").apply { writeText("x") }
        dao.upsert(DownloadEntity("album:a", "album", "a", "A", addedAt = 1))
        val files = listOf(
            DownloadFileEntity("track:t1", "track", "t1", path = done.path, urlPath = "/x", state = DownloadFileState.DONE),
            DownloadFileEntity("track:t2", "track", "t2", path = missing.path, urlPath = "/x", state = DownloadFileState.DONE),
            DownloadFileEntity("track:t3", "track", "t3", path = queued.path, urlPath = "/x", state = DownloadFileState.QUEUED),
            DownloadFileEntity("book:b:f", "book", "b", "f", path = done.path, urlPath = "/x", state = DownloadFileState.DONE),
            DownloadFileEntity("episode:e", "episode", "e", path = done.path, urlPath = "/x", state = DownloadFileState.DONE),
        )
        dao.insertFiles(files)
        dao.insertMembers(files.mapIndexed { i, f -> DownloadMemberEntity("album:a", f.fileKey, i) })
        val found = DownloadedFiles(dao)
        // the lookups block on Room, as the data source's loader thread does
        kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
            assertEquals(done, found.track("t1"))
            assertNull(found.track("t2"))
            assertNull(found.track("t3"))
            assertNull(found.track("nope"))
            assertEquals(done, found.bookFile("b", "f"))
            assertEquals(done, found.episode("e"))
        }
        // a file finishing later shows up without asking again (the flow keeps the map current)
        dao.updateFile("track:t3", 1, 1, null, DownloadFileState.DONE)
        val until = System.currentTimeMillis() + 5_000
        while (kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { found.track("t3") } == null && System.currentTimeMillis() < until) {
            kotlinx.coroutines.delay(20)
        }
        assertEquals(queued, kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { found.track("t3") })
        found.close()
        db.close()
    }

    @Test fun warmLoadsTheMapOffTheMainThreadSoLookupsNeedNoQuery() = runBlocking {
        val db = memoryDb()
        val dao = db.downloadDao()
        val done = File(tmp.root, "t1").apply { writeText("x") }
        dao.upsert(DownloadEntity("album:a", "album", "a", "A", addedAt = 1))
        val f = DownloadFileEntity("track:t1", "track", "t1", path = done.path, urlPath = "/x", state = DownloadFileState.DONE)
        dao.insertFiles(listOf(f))
        dao.insertMembers(listOf(DownloadMemberEntity("album:a", f.fileKey, 0)))
        val found = DownloadedFiles(dao)
        assertEquals(0, found.knownCount())
        found.warm()
        assertEquals(1, found.knownCount())
        // loaded: the lookup is a map read
        assertEquals(done, found.track("t1"))
        found.warm() // a second call is a no-op
        assertEquals(1, found.knownCount())
        found.close()
        db.close()
    }

    @Test fun aFileDeletedAfterTheMapWasBuiltIsNoLongerFound() = runBlocking {
        val db = memoryDb()
        val dao = db.downloadDao()
        val done = File(tmp.root, "t1").apply { writeText("x") }
        dao.upsert(DownloadEntity("album:a", "album", "a", "A", addedAt = 1))
        val f = DownloadFileEntity("track:t1", "track", "t1", path = done.path, urlPath = "/x", state = DownloadFileState.DONE)
        dao.insertFiles(listOf(f))
        dao.insertMembers(listOf(DownloadMemberEntity("album:a", f.fileKey, 0)))
        val found = DownloadedFiles(dao)
        found.warm()
        assertEquals(done, found.track("t1"))
        done.delete() // a removed card or a file deleted outside the app: no row changes
        assertNull(found.track("t1"))
        found.close()
        db.close()
    }
}
