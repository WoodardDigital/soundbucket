package com.woodarddigital.soundbucket.core.database

import com.woodarddigital.soundbucket.core.database.entity.BookmarkEntity
import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProgressBookmarkDaoTest : DbTestBase() {
    private val progress get() = db.progressDao()
    private val bookmarks get() = db.bookmarkDao()

    @Test
    fun progressStrictlyNewerWinsAndTiesKeepStored() = runBlocking {
        assertTrue(progress.upsertIfNewer(progress("b1", positionMs = 100, at = 10)))
        assertFalse(progress.upsertIfNewer(progress("b1", positionMs = 999, at = 10))) // tie
        assertFalse(progress.upsertIfNewer(progress("b1", positionMs = 999, at = 9))) // older
        assertEquals(100L, progress.get(ProgressTargetType.BOOK, "b1")!!.positionMs)
        assertTrue(progress.upsertIfNewer(progress("b1", positionMs = 200, at = 11)))
        assertEquals(200L, progress.observe(ProgressTargetType.BOOK, "b1").first()!!.positionMs)
    }

    @Test
    fun progressKeyedByTargetType() = runBlocking {
        progress.upsertIfNewer(progress("x", positionMs = 1, at = 1, type = ProgressTargetType.BOOK))
        progress.upsertIfNewer(progress("x", positionMs = 2, at = 1, type = ProgressTargetType.EPISODE))
        assertEquals(1L, progress.get(ProgressTargetType.BOOK, "x")!!.positionMs)
        assertEquals(2L, progress.get(ProgressTargetType.EPISODE, "x")!!.positionMs)
    }

    @Test
    fun progressBatchObserveAndServerAck() = runBlocking {
        val stored = progress.upsertAllIfNewer(listOf(progress("a", at = 1), progress("b", at = 2), progress("a", at = 1)))
        assertEquals(2, stored)
        assertEquals(
            setOf("a", "b"),
            progress.observeForIds(ProgressTargetType.BOOK, listOf("a", "b", "c")).first().map { it.targetId }.toSet(),
        )
        assertEquals(listOf("b", "a"), progress.observeAll(ProgressTargetType.BOOK).first().map { it.targetId })
        assertEquals(1, progress.markServerUpdated(ProgressTargetType.BOOK, "a", 1, 500))
        assertEquals(0, progress.markServerUpdated(ProgressTargetType.BOOK, "a", 99, 600)) // a newer local write stays pending
        assertEquals(500L, progress.get(ProgressTargetType.BOOK, "a")!!.serverUpdatedAt)
    }

    private fun bm(id: String, pos: Long, at: Long, created: Long = at, item: String = "b1", note: String = "n", deleted: Long? = null) =
        BookmarkEntity(id, item, pos, note, created, at, deleted)

    @Test
    fun bookmarksOrderedByPositionThenCreatedExcludingTombstones() = runBlocking {
        bookmarks.upsertAllIfNotOlder(
            listOf(
                bm("c", 500, 1, created = 3),
                bm("a", 100, 1, created = 5),
                bm("b", 500, 1, created = 2),
                bm("gone", 50, 1, deleted = 1),
                bm("other", 10, 1, item = "b2"),
            ),
        )
        assertEquals(listOf("a", "b", "c"), bookmarks.observeForItem("b1").first().map { it.id })
        assertEquals(4, bookmarks.getAllForItem("b1").size)
    }

    @Test
    fun bookmarkNewerWinsAndTiesGoToIncoming() = runBlocking {
        assertTrue(bookmarks.upsertIfNotOlder(bm("a", 100, at = 10, note = "first")))
        assertFalse(bookmarks.upsertIfNotOlder(bm("a", 100, at = 9, note = "older")))
        assertTrue(bookmarks.upsertIfNotOlder(bm("a", 100, at = 10, note = "tie")))
        assertEquals("tie", bookmarks.get("a")!!.note)
        assertTrue(bookmarks.upsertIfNotOlder(bm("a", 100, at = 11, note = "newer")))
        assertEquals("newer", bookmarks.get("a")!!.note)
    }

    @Test
    fun tombstoneBeatsOlderUpsertButLosesToNewerOne() = runBlocking {
        bookmarks.upsertIfNotOlder(bm("a", 100, at = 10))
        assertTrue(bookmarks.markDeleted("a", at = 20))
        assertEquals(20L, bookmarks.get("a")!!.deletedAt)
        assertTrue(bookmarks.observeForItem("b1").first().isEmpty())

        // A stale server copy cannot bring it back.
        assertFalse(bookmarks.upsertIfNotOlder(bm("a", 100, at = 15)))
        assertTrue(bookmarks.observeForItem("b1").first().isEmpty())

        // An edit made after the delete (another device) does.
        assertTrue(bookmarks.upsertIfNotOlder(bm("a", 100, at = 30, note = "back")))
        assertNull(bookmarks.get("a")!!.deletedAt)
        assertEquals(1, bookmarks.observeForItem("b1").first().size)
    }

    @Test
    fun markDeletedOnUnknownOrNewerBookmarkIsRejectedAndTombstonesPurge() = runBlocking {
        assertFalse(bookmarks.markDeleted("nope", 5))
        bookmarks.upsertIfNotOlder(bm("a", 1, at = 50))
        assertFalse(bookmarks.markDeleted("a", 40))
        assertEquals(0, bookmarks.purgeTombstone("a")) // live row is not a tombstone
        bookmarks.markDeleted("a", 60)
        assertEquals(1, bookmarks.purgeTombstone("a"))
        assertNull(bookmarks.get("a"))
    }
}
