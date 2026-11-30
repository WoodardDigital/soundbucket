package com.woodarddigital.soundbucket.core.database

import com.woodarddigital.soundbucket.core.database.entity.HomeRowEntity
import com.woodarddigital.soundbucket.core.database.entity.LibraryEntity
import com.woodarddigital.soundbucket.core.database.entity.OutboxEntity
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CacheOutboxDaoTest : DbTestBase() {
    @Test
    fun librariesKeepServerOrderAndReplaceAllDropsMissing() = runBlocking {
        val dao = db.libraryDao()
        fun lib(id: String, kind: String) = LibraryEntity(id, "Lib $id", kind, "listener", true)
        dao.replaceAll(listOf(lib("z", "book"), lib("a", "music"), lib("m", "book")))
        assertEquals(listOf("z", "a", "m"), dao.observeAll().first().map { it.id })
        assertEquals(listOf("z", "m"), dao.observeByKind("book").first().map { it.id })
        dao.replaceAll(listOf(lib("m", "book"), lib("new", "podcast")))
        assertEquals(listOf("m", "new"), dao.getAll().map { it.id })
        assertNotNull(dao.observeById("m").first())
        dao.replaceAll(emptyList())
        assertTrue(dao.getAll().isEmpty())
    }

    @Test
    fun homeRowsRoundTripAndDeleteByPrefix() = runBlocking {
        val dao = db.homeRowDao()
        dao.upsertAll(
            listOf(
                HomeRowEntity("home:continue", "[1]", 10),
                HomeRowEntity("home:recent", "[2]", 11),
                HomeRowEntity("music:recent", "[3]", 12),
            ),
        )
        assertEquals("[1]", dao.observe("home:continue").first()!!.json)
        dao.upsert(HomeRowEntity("home:continue", "[9]", 20))
        assertEquals(20L, dao.get("home:continue")!!.fetchedAt)
        dao.deleteByPrefix("home:")
        assertNull(dao.get("home:recent"))
        assertNotNull(dao.get("music:recent"))
        dao.delete("music:recent")
        assertNull(dao.get("music:recent"))
    }

    @Test
    fun cacheMetaRoundTripTotalAndPrefixInvalidation() = runBlocking {
        val dao = db.cacheMetaDao()
        dao.touch("books:list:lib1:added", 1000, total = 42)
        dao.touch("books:list:lib2:title", 2000)
        dao.touch("album:a_1", 3000)
        assertEquals(42, dao.get("books:list:lib1:added")!!.total)
        assertNull(dao.get("books:list:lib2:title")!!.total)
        assertEquals(3000L, dao.fetchedAt("album:a_1"))
        assertNull(dao.fetchedAt("album:other"))
        assertEquals(1000L, dao.observe("books:list:lib1:added").first()!!.fetchedAt)

        dao.touch("books:list:lib1:added", 5000, total = 43)
        assertEquals(5000L, dao.fetchedAt("books:list:lib1:added"))

        dao.deleteByPrefix("books:list:")
        assertNull(dao.get("books:list:lib2:title"))
        assertNotNull(dao.get("album:a_1"))
        dao.deleteByPrefix("album:a_") // underscore is literal, not a wildcard
        assertNull(dao.get("album:a_1"))
        dao.touch("x", 1)
        dao.delete("x")
        assertNull(dao.get("x"))
    }

    @Test
    fun syncStateRoundTrip() = runBlocking {
        val dao = db.syncStateDao()
        assertNull(dao.get("progressSince"))
        dao.setLong("progressSince", 1234)
        assertEquals(1234L, dao.getLong("progressSince"))
        dao.set("likesUpdatedAt", "99")
        dao.set("likesUpdatedAt", "100")
        assertEquals("100", dao.observe("likesUpdatedAt").first())
        dao.delete("likesUpdatedAt")
        assertNull(dao.get("likesUpdatedAt"))
        dao.set("notNumber", "abc")
        assertNull(dao.getLong("notNumber"))
    }

    private fun entry(kind: String, payload: String = "{}", key: String? = null, at: Long = 1) =
        OutboxEntity(kind = kind, payload = payload, createdAt = at, dedupeKey = key)

    @Test
    fun peekBatchReturnsOldestFirstFilteredByKindAndDue() = runBlocking {
        val dao = db.outboxDao()
        val a = dao.enqueue(entry("progress", "a"))
        val b = dao.enqueue(entry("like", "b"))
        val c = dao.enqueue(entry("progress", "c"))
        val d = dao.enqueue(entry("bookmark", "d"))
        assertTrue(a < b && b < c && c < d)

        assertEquals(listOf("a", "c", "d"), dao.peekBatch(listOf("progress", "bookmark"), 10, now = 0).map { it.payload })
        assertEquals(listOf("a", "c"), dao.peekBatch("progress", 10, now = 0).map { it.payload })
        assertEquals(listOf("a"), dao.peekBatch(listOf("progress", "bookmark"), 1, now = 0).map { it.payload })

        dao.markFailed(a, "boom", nextAttemptAt = 5000)
        // Backed-off row is skipped until due, later rows are not blocked.
        assertEquals(listOf("c", "d"), dao.peekBatch(listOf("progress", "bookmark"), 10, now = 4999).map { it.payload })
        assertEquals(listOf("a", "c", "d"), dao.peekBatch(listOf("progress", "bookmark"), 10, now = 5000).map { it.payload })
        assertEquals(0L, dao.earliestNextAttemptAt())
    }

    @Test
    fun markFailedCountsAttemptsAndKeepsError() = runBlocking {
        val dao = db.outboxDao()
        val id = dao.enqueue(entry("progress"))
        dao.markFailed(id, "timeout", 100)
        dao.markFailed(id, "http 500", 200)
        val row = dao.getAll().single()
        assertEquals(2, row.attempts)
        assertEquals("http 500", row.lastError)
        assertEquals(200L, row.nextAttemptAt)
        assertEquals(200L, dao.earliestNextAttemptAt())
    }

    @Test
    fun enqueueCoalescesByDedupeKeyLatestWins() = runBlocking {
        val dao = db.outboxDao()
        dao.enqueue(entry("progress", "p1-old", key = "progress:book:1"))
        dao.enqueue(entry("progress", "p2", key = "progress:book:2"))
        val latest = dao.enqueue(entry("progress", "p1-new", key = "progress:book:1"))
        dao.enqueue(entry("like", "no-key-1"))
        dao.enqueue(entry("like", "no-key-2"))

        assertEquals(4, dao.count())
        assertEquals("p1-new", dao.findByDedupeKey("progress:book:1")!!.payload)
        assertEquals(latest, dao.findByDedupeKey("progress:book:1")!!.id)
        assertNull(dao.findByDedupeKey("progress:book:3"))
        // Coalesced writes move to the back of the queue.
        assertEquals(listOf("p2", "p1-new"), dao.peekBatch("progress", 10, 0).map { it.payload })
    }

    @Test
    fun deleteByIdsAndCountFlow() = runBlocking {
        val dao = db.outboxDao()
        val ids = (1..3).map { dao.enqueue(entry(if (it == 3) "like" else "progress", "$it")) }
        assertEquals(3, dao.observeCount().first())
        assertEquals(2, dao.observeCount("progress").first())
        dao.deleteByIds(ids.take(2))
        assertEquals(1, dao.observeCount().first())
        assertEquals(0, dao.observeCount("progress").first())
        dao.deleteByIds(emptyList())
        dao.deleteAll()
        assertEquals(0, dao.count())
        assertNull(dao.earliestNextAttemptAt())
    }
}
