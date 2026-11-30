package com.woodarddigital.soundbucket.core.database

import com.woodarddigital.soundbucket.core.database.dao.BookSort
import com.woodarddigital.soundbucket.core.database.dao.BookStatus
import com.woodarddigital.soundbucket.core.database.dao.likePattern
import com.woodarddigital.soundbucket.core.database.entity.BookChapterEntity
import com.woodarddigital.soundbucket.core.database.entity.BookFileEntity
import com.woodarddigital.soundbucket.core.database.entity.BookSummaryRow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BookDaoTest : DbTestBase() {
    private val books get() = db.bookDao()

    private suspend fun seed() {
        books.upsertBook(book("b1", "Zebra", authors = listOf("Alice Adams"), addedAt = 100))
        books.upsertBook(book("b2", "apple", authors = listOf("Zed Zeta"), addedAt = 300))
        books.upsertBook(book("b3", "Mango", authors = listOf("Mia Moon"), addedAt = 200, libraryId = "lib-2"))
        db.progressDao().upsertIfNewer(progress("b1", positionMs = 5000, at = 10))
        db.progressDao().upsertIfNewer(progress("b3", positionMs = 9000, finished = true, at = 20))
        db.progressDao().upsertIfNewer(progress("b2", positionMs = 0, at = 5))
    }

    private suspend fun ids(
        library: String? = null,
        query: String? = null,
        sort: BookSort = BookSort.ADDED,
        status: BookStatus = BookStatus.ALL,
        descending: Boolean = sort.defaultDescending,
        limit: Int = -1,
    ) = books.observeList(library, query, sort, descending, status, limit).first().map { it.book.id }

    @Test
    fun sortsAddedTitleAuthorProgress() = runBlocking {
        seed()
        assertEquals(listOf("b2", "b3", "b1"), ids(sort = BookSort.ADDED))
        assertEquals(listOf("b1", "b3", "b2"), ids(sort = BookSort.ADDED, descending = false))
        assertEquals(listOf("b2", "b3", "b1"), ids(sort = BookSort.TITLE))
        assertEquals(listOf("b1", "b3", "b2"), ids(sort = BookSort.TITLE, descending = true))
        assertEquals(listOf("b1", "b3", "b2"), ids(sort = BookSort.AUTHOR))
        // Newest progress first: b3 (20), b1 (10), b2 (5).
        assertEquals(listOf("b3", "b1", "b2"), ids(sort = BookSort.PROGRESS))
    }

    @Test
    fun progressSortPutsBooksWithoutProgressLast() = runBlocking {
        seed()
        books.upsertBook(book("b4", "None", addedAt = 1))
        assertEquals("b4", ids(sort = BookSort.PROGRESS).last())
    }

    @Test
    fun filtersByLibrary() = runBlocking {
        seed()
        assertEquals(listOf("b3"), ids(library = "lib-2"))
        assertEquals(3, ids(library = null).size)
    }

    @Test
    fun searchMatchesTitleAndAuthorsAndEscapesWildcards() = runBlocking {
        seed()
        assertEquals(listOf("b1"), ids(query = "alice"))
        assertEquals(listOf("b2"), ids(query = "APP"))
        assertTrue(ids(query = "%").isEmpty())
        assertEquals(3, ids(query = "  ").size)
        assertEquals(listOf("b1"), books.search("zebra").map { it.id })
        assertEquals("%100\\%%", likePattern("100%"))
    }

    @Test
    fun statusFilters() = runBlocking {
        seed()
        books.upsertBook(book("b4", "Untouched", addedAt = 1))
        assertEquals(listOf("b1"), ids(status = BookStatus.IN_PROGRESS))
        assertEquals(listOf("b3"), ids(status = BookStatus.FINISHED))
        // No row, and a row at position 0, both count as not started.
        assertEquals(setOf("b2", "b4"), ids(status = BookStatus.NOT_STARTED).toSet())
        assertEquals(4, ids(status = BookStatus.ALL).size)
    }

    @Test
    fun limitCapsTheList() = runBlocking {
        seed()
        assertEquals(listOf("b2", "b3"), ids(limit = 2))
    }

    @Test
    fun summaryUpsertKeepsCachedDetail() = runBlocking {
        books.upsertBook(book("b1", "Old").copy(description = "About", isbn = "123", detailFetchedAt = 55, canDownload = true))
        books.upsertSummaries(
            listOf(
                BookSummaryRow("b1", "lib-b", "New title", "Sub", "[]", "[]", "[]", "Someone", 10, "hash", 7),
                BookSummaryRow("b9", "lib-b", "Fresh", null, "[]", "[]", "[]", "", 10, null, 8),
            ),
        )
        val b1 = books.getById("b1")!!
        assertEquals("New title", b1.title)
        assertEquals("About", b1.description)
        assertEquals(55L, b1.detailFetchedAt)
        assertEquals(true, b1.canDownload)
        assertNull(books.getById("b9")!!.detailFetchedAt)
    }

    @Test
    fun replaceDetailReplacesFilesAndChaptersAndCascadesOnDelete() = runBlocking {
        val b = book("b1")
        fun file(i: Int) = BookFileEntity("f$i", "b1", i, i * 100L, 100, 5, "audio/mpeg", null, null, "/dl/$i")
        books.replaceDetail(
            b,
            listOf(file(1), file(0)),
            listOf(BookChapterEntity("b1", 1, 100, 200, "Two"), BookChapterEntity("b1", 0, 0, 100, "One")),
        )
        assertEquals(listOf("f0", "f1"), books.observeFiles("b1").first().map { it.id })
        assertEquals(listOf("One", "Two"), books.observeChapters("b1").first().map { it.title })

        books.replaceDetail(b, listOf(file(0)), emptyList())
        assertEquals(1, books.getFiles("b1").size)
        assertTrue(books.getChapters("b1").isEmpty())

        books.delete("b1")
        assertTrue(books.getFiles("b1").isEmpty())
    }

    @Test
    fun byIdsAndWithProgress() = runBlocking {
        seed()
        assertEquals(setOf("b1", "b2"), books.observeByIds(listOf("b1", "b2", "nope")).first().map { it.id }.toSet())
        val withProgress = books.observeWithProgress("b1").first()
        assertEquals(5000L, withProgress!!.progress!!.positionMs)
        assertNull(books.observeWithProgressByIds(listOf("b4")).first().firstOrNull())
        assertNotNull(books.observeWithProgressByIds(listOf("b1")).first().single().progress)
    }

    @Test
    fun refJsonRoundTrips() {
        val refs = listOf(RefJson("1", "Ann \"Q\" Lee"), RefJson("2", "Bo"))
        assertEquals(refs, EntityJson.decodeRefs(EntityJson.refs(refs)))
        assertEquals("Ann \"Q\" Lee, Bo", EntityJson.namesText(refs))
        assertTrue(EntityJson.decodeRefs(null).isEmpty())
    }
}
