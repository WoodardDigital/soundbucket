package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.BookChapterEntity
import com.woodarddigital.soundbucket.core.database.entity.BookEntity
import com.woodarddigital.soundbucket.core.database.entity.BookFileEntity
import com.woodarddigital.soundbucket.core.database.entity.BookSummaryRow
import com.woodarddigital.soundbucket.core.database.entity.BookWithProgress
import com.woodarddigital.soundbucket.core.database.entity.PROGRESS_COLUMNS
import kotlinx.coroutines.flow.Flow

@Dao
abstract class BookDao {
    /** Insert-or-update of the list columns only; cached detail columns survive. */
    @Upsert(entity = BookEntity::class)
    abstract suspend fun upsertSummaries(rows: List<BookSummaryRow>)

    /** Full-row upsert (the detail columns included). */
    @Upsert
    abstract suspend fun upsertBook(book: BookEntity)

    @Query("SELECT * FROM books WHERE id = :id")
    abstract fun observeById(id: String): Flow<BookEntity?>

    @Query("SELECT * FROM books WHERE id = :id")
    abstract suspend fun getById(id: String): BookEntity?

    @Query("SELECT * FROM books WHERE id IN (:ids)")
    abstract fun observeByIds(ids: List<String>): Flow<List<BookEntity>>

    @Query(
        "SELECT b.*, $PROGRESS_COLUMNS FROM books b " +
            "LEFT JOIN progress p ON p.targetType = 'book' AND p.targetId = b.id WHERE b.id IN (:ids)",
    )
    abstract fun observeWithProgressByIds(ids: List<String>): Flow<List<BookWithProgress>>

    @Query(
        "SELECT b.*, $PROGRESS_COLUMNS FROM books b " +
            "LEFT JOIN progress p ON p.targetType = 'book' AND p.targetId = b.id WHERE b.id = :id",
    )
    abstract fun observeWithProgress(id: String): Flow<BookWithProgress?>

    @Query(
        """
        SELECT b.*, $PROGRESS_COLUMNS FROM books b
        LEFT JOIN progress p ON p.targetType = 'book' AND p.targetId = b.id
        WHERE (:libraryId IS NULL OR b.libraryId = :libraryId)
          AND b.libraryId NOT IN (SELECT id FROM libraries WHERE bookLayout = 'sermons')
          AND b.id NOT IN (SELECT id FROM sermons)
          AND (:pattern IS NULL OR b.title LIKE :pattern ESCAPE '\' OR b.authorsText LIKE :pattern ESCAPE '\')
          AND (:status = 'all'
            OR (:status = 'inprogress' AND COALESCE(p.positionMs, 0) > 0 AND COALESCE(p.isFinished, 0) = 0)
            OR (:status = 'finished' AND COALESCE(p.isFinished, 0) = 1)
            OR (:status = 'notstarted' AND COALESCE(p.positionMs, 0) = 0 AND COALESCE(p.isFinished, 0) = 0)
            OR (:status = 'downloaded' AND EXISTS (
                SELECT 1 FROM downloads d WHERE d.id = 'book:' || b.id AND d.state = 'complete')))
        ORDER BY
          CASE WHEN :sort = 'added' AND :descending = 0 THEN b.addedAt END ASC,
          CASE WHEN :sort = 'added' AND :descending = 1 THEN b.addedAt END DESC,
          CASE WHEN :sort = 'title' AND :descending = 0 THEN b.title END COLLATE NOCASE ASC,
          CASE WHEN :sort = 'title' AND :descending = 1 THEN b.title END COLLATE NOCASE DESC,
          CASE WHEN :sort = 'author' AND :descending = 0 THEN b.authorsText END COLLATE NOCASE ASC,
          CASE WHEN :sort = 'author' AND :descending = 1 THEN b.authorsText END COLLATE NOCASE DESC,
          CASE WHEN :sort = 'progress' AND :descending = 0 THEN p.clientUpdatedAt END ASC,
          CASE WHEN :sort = 'progress' AND :descending = 1 THEN p.clientUpdatedAt END DESC,
          b.title COLLATE NOCASE ASC, b.id ASC
        LIMIT :limit
        """,
    )
    protected abstract fun observeListRaw(
        libraryId: String?,
        pattern: String?,
        sort: String,
        status: String,
        descending: Boolean,
        limit: Int,
    ): Flow<List<BookWithProgress>>

    /**
     * The books list. [libraryId] null means all libraries, [query] matches title and authors, [limit] -1 means no
     * limit (page by raising it; Room re-emits). Status uses the joined progress row.
     */
    fun observeList(
        libraryId: String? = null,
        query: String? = null,
        sort: BookSort = BookSort.ADDED,
        descending: Boolean = sort.defaultDescending,
        status: BookStatus = BookStatus.ALL,
        limit: Int = -1,
    ): Flow<List<BookWithProgress>> =
        observeListRaw(libraryId, likePattern(query), sort.key, status.key, descending, limit)

    @Query(
        "SELECT * FROM books WHERE (title LIKE :pattern ESCAPE '\\' OR authorsText LIKE :pattern ESCAPE '\\') " +
            "AND libraryId NOT IN (SELECT id FROM libraries WHERE bookLayout = 'sermons') " +
            "AND id NOT IN (SELECT id FROM sermons) ORDER BY title COLLATE NOCASE LIMIT :limit",
    )
    protected abstract suspend fun searchRaw(pattern: String, limit: Int): List<BookEntity>

    /** Local search fallback over title and authors. */
    suspend fun search(query: String, limit: Int = 50): List<BookEntity> =
        likePattern(query)?.let { searchRaw(it, limit) }.orEmpty()

    @Query("DELETE FROM books WHERE id = :id")
    abstract suspend fun delete(id: String)

    // --- detail: files and chapters ---

    @Query("SELECT * FROM book_files WHERE itemId = :itemId ORDER BY idx")
    abstract fun observeFiles(itemId: String): Flow<List<BookFileEntity>>

    @Query("SELECT * FROM book_files WHERE itemId = :itemId ORDER BY idx")
    abstract suspend fun getFiles(itemId: String): List<BookFileEntity>

    @Query("SELECT * FROM book_chapters WHERE itemId = :itemId ORDER BY idx")
    abstract fun observeChapters(itemId: String): Flow<List<BookChapterEntity>>

    @Query("SELECT * FROM book_chapters WHERE itemId = :itemId ORDER BY idx")
    abstract suspend fun getChapters(itemId: String): List<BookChapterEntity>

    @Upsert
    protected abstract suspend fun upsertFiles(files: List<BookFileEntity>)

    @Upsert
    protected abstract suspend fun upsertChapters(chapters: List<BookChapterEntity>)

    @Query("DELETE FROM book_files WHERE itemId = :itemId")
    protected abstract suspend fun deleteFiles(itemId: String)

    @Query("DELETE FROM book_chapters WHERE itemId = :itemId")
    protected abstract suspend fun deleteChapters(itemId: String)

    /** Stores a fetched detail: the book row (detail columns included) with its files and chapters replaced. */
    @Transaction
    open suspend fun replaceDetail(
        book: BookEntity,
        files: List<BookFileEntity>,
        chapters: List<BookChapterEntity>,
    ) {
        upsertBook(book)
        deleteFiles(book.id)
        deleteChapters(book.id)
        upsertFiles(files)
        upsertChapters(chapters)
    }
}
