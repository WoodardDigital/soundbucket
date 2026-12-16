package com.woodarddigital.soundbucket.core.database

import android.content.Context
import androidx.room.Room
import androidx.room.testing.MigrationTestHelper
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.woodarddigital.soundbucket.core.database.dao.BookStatus
import com.woodarddigital.soundbucket.core.database.dao.SermonStatus
import com.woodarddigital.soundbucket.core.database.di.DatabaseModule
import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Pre-ship review of migration 5 -> 6 on a phone as the previous release left it: sermons cached in the book tables
 * (list rows and opened details), one of them downloaded, one half listened, next to ordinary books.
 *
 * What the player needs to play a downloaded sermon with no connection is exactly what it needs for a book:
 * `RepositorySpokenSource.book(id)` reads the `books` row (with `detailFetchedAt`) and its `book_files`; the
 * downloaded bytes are found through `download_files`. The sermon detail screen and the Sermons "Downloaded" filter
 * read the `sermons` row.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SermonMigrationReviewTest {
    private val name = "sermon-migration-review.db"

    @get:Rule
    val helper = MigrationTestHelper(
        InstrumentationRegistry.getInstrumentation(),
        SoundBucketDatabase::class.java,
        emptyList(),
        FrameworkSQLiteOpenHelperFactory(),
    )

    private fun book(sql: SupportSQLiteDatabase, id: String, library: String, title: String, author: String, detail: Boolean) {
        sql.execSQL(
            "INSERT INTO books (id, libraryId, title, subtitle, authorsJson, narratorsJson, seriesJson, authorsText, durationMs, " +
                "coverHash, addedAt, canDownload, detailFetchedAt) VALUES ('$id', '$library', '$title', NULL, " +
                "'[{\"id\":\"p-$author\",\"name\":\"$author\"}]', '[]', '[]', '$author', 2520000, 'h-$id', 100, " +
                (if (detail) "1, 5000" else "NULL, NULL") + ")",
        )
        if (detail) {
            sql.execSQL(
                "INSERT INTO book_files (id, itemId, idx, offsetMs, durationMs, size, mime, downloadPath) " +
                    "VALUES ('f-$id', '$id', 0, 0, 2520000, 25000000, 'audio/mpeg', '/api/items/$id/files/f-$id/download')",
            )
        }
    }

    private fun download(sql: SupportSQLiteDatabase, id: String, title: String) {
        sql.execSQL(
            "INSERT INTO downloads (id, kind, targetId, title, subtitle, state, totalBytes, doneBytes, fileCount, doneFiles, skipped, " +
                "stale, gone, auto, addedAt, finishedAt) VALUES ('book:$id', 'book', '$id', '$title', 'Pastor Example', 'complete', " +
                "25000000, 25000000, 1, 1, 0, 0, 0, 0, 10, 20)",
        )
        sql.execSQL(
            "INSERT INTO download_files (fileKey, kind, ownerId, fileId, path, urlPath, size, bytesDone, state, mime, needsAudioPrep, attempts) " +
                "VALUES ('book:$id:f-$id', 'book', '$id', 'f-$id', '/data/downloads/$id.mp3', '/api/items/$id/files/f-$id/download', " +
                "25000000, 25000000, 'complete', 'audio/mpeg', 0, 1)",
        )
    }

    /** The previous release's database: a sermons library and a books library, both browsed, some of it downloaded. */
    private fun seedV5() {
        helper.createDatabase(name, 5).use { sql ->
            val lib = "INSERT INTO libraries (id, name, kind, role, canDownload, canUpload, owned, storageType, isPrivate, position, bookLayout) VALUES "
            sql.execSQL(lib + "('l-sermons', 'Messages', 'book', 'member', 1, 0, 0, 'gdrive', 0, 0, 'sermons')")
            sql.execSQL(lib + "('l-books', 'Audiobooks', 'book', 'member', 1, 0, 0, 's3', 0, 1, 'folders')")
            book(sql, "s-downloaded", "l-sermons", "Faith", "Pastor Example", detail = true)
            book(sql, "s-opened", "l-sermons", "Hope", "Pastor Example", detail = true)
            book(sql, "s-listed", "l-sermons", "Grace", "Teacher Sample", detail = false)
            book(sql, "b-downloaded", "l-books", "Emma", "Jane Austen", detail = true)
            book(sql, "b-listed", "l-books", "Persuasion", "Jane Austen", detail = false)
            download(sql, "s-downloaded", "Faith")
            download(sql, "b-downloaded", "Emma")
            val progress = "INSERT INTO progress (targetType, targetId, positionMs, durationMs, isFinished, finishedAt, clientUpdatedAt, serverUpdatedAt) VALUES "
            sql.execSQL(progress + "('book', 's-downloaded', 600000, 2520000, 0, NULL, 900, 901)")
            sql.execSQL(progress + "('book', 's-opened', 2520000, 2520000, 1, 950, 950, 951)")
            sql.execSQL(progress + "('book', 'b-downloaded', 5000, 2520000, 0, NULL, 800, 801)")
            // A progress write made offline that has not reached the server yet.
            sql.execSQL(
                "INSERT INTO outbox (kind, payload, createdAt, attempts, nextAttemptAt) VALUES " +
                    "('progress', '{\"itemId\":\"s-downloaded\",\"targetType\":\"book\",\"positionMs\":600000}', 900, 0, 0)",
            )
            sql.execSQL("INSERT INTO cache_meta (`key`, fetchedAt, total) VALUES ('books:list:sermons:all:added:desc:all:', 1, 3)")
            sql.execSQL("INSERT INTO cache_meta (`key`, fetchedAt, total) VALUES ('books:list:all:added:desc:all:', 1, 2)")
            sql.execSQL("INSERT INTO cache_meta (`key`, fetchedAt) VALUES ('book:s-downloaded', 1)")
        }
    }

    private fun migrated(): SoundBucketDatabase {
        seedV5()
        helper.runMigrationsAndValidate(name, 6, true, *DatabaseModule.MIGRATIONS).close()
        val context = ApplicationProvider.getApplicationContext<Context>()
        return Room.databaseBuilder(context, SoundBucketDatabase::class.java, name)
            .addMigrations(*DatabaseModule.MIGRATIONS)
            .build()
    }

    @Test
    fun theBooksListHasNoSermonAndKeepsEveryBookAfterTheUpgrade() {
        val db = migrated()
        try {
            runBlocking {
                assertEquals(listOf("Emma", "Persuasion"), db.bookDao().observeList().first().map { it.book.title }.sorted())
                assertEquals(listOf("Emma"), db.bookDao().observeList(status = BookStatus.DOWNLOADED).first().map { it.book.title })
                // The book's own playback rows and download are untouched.
                assertNotNull(db.bookDao().getById("b-downloaded")?.detailFetchedAt)
                assertEquals(listOf("f-b-downloaded"), db.bookDao().getFiles("b-downloaded").map { it.id })
            }
        } finally {
            db.close()
        }
    }

    @Test
    fun progressTheOutboxAndTheDownloadRowsSurviveTheUpgrade() {
        val db = migrated()
        try {
            runBlocking {
                val half = db.progressDao().get(ProgressTargetType.BOOK, "s-downloaded")
                assertEquals(600_000L, half?.positionMs)
                assertEquals(false, half?.isFinished)
                assertEquals(true, db.progressDao().get(ProgressTargetType.BOOK, "s-opened")?.isFinished)
                assertEquals(1, db.outboxDao().count())
                val sql = db.openHelper.readableDatabase
                sql.query("SELECT state, doneBytes FROM downloads WHERE id = 'book:s-downloaded'").use {
                    assertTrue(it.moveToFirst())
                    assertEquals("complete", it.getString(0))
                    assertEquals(25_000_000L, it.getLong(1))
                }
                sql.query("SELECT state, path FROM download_files WHERE fileKey = 'book:s-downloaded:f-s-downloaded'").use {
                    assertTrue(it.moveToFirst())
                    assertEquals("complete", it.getString(0))
                }
            }
        } finally {
            db.close()
        }
    }

    /**
     * The download is still on the phone and still listed in Downloads, so it has to play with no connection, as it
     * did before the upgrade. The player can only do that from the cached playback rows: with them gone,
     * `RepositorySpokenSource.book("s-downloaded")` answers null (nothing to refresh from offline) and
     * `PlaybackEngine.playBook` stops at "check your connection".
     */
    @Test
    fun aDownloadedSermonKeepsThePlaybackRowsThePlayerReadsOffline() {
        val db = migrated()
        try {
            runBlocking {
                val row = db.bookDao().getById("s-downloaded")
                assertNotNull("the downloaded sermon's playback row was deleted by the migration", row)
                assertNotNull(row?.detailFetchedAt)
                assertEquals(listOf("f-s-downloaded"), db.bookDao().getFiles("s-downloaded").map { it.id })
            }
        } finally {
            db.close()
        }
    }

    /**
     * After the upgrade the phone must still know that the downloaded id is a sermon: Downloads opens `BookDetail(id)`
     * and only the `sermons` table (`SermonsRepository.isSermon`) sends that to the sermon screen; without a row the
     * book screen asks `/api/items/:id`, which now answers 404 ("Book not found"). The Sermons list's Downloaded filter
     * reads the same table, so without a row a downloaded sermon is not listed offline either.
     */
    @Test
    fun aDownloadedSermonIsAKnownSermonRightAfterTheUpgrade() {
        val db = migrated()
        try {
            runBlocking {
                assertTrue("no sermons row for the downloaded sermon", db.sermonDao().exists("s-downloaded"))
                assertEquals(
                    listOf("s-downloaded"),
                    db.sermonDao().observeList(status = SermonStatus.DOWNLOADED).first().map { it.sermon.id },
                )
            }
        } finally {
            db.close()
        }
    }

    /** Second pass: what the seeded row carries, and what stays out of it. */
    @Test
    fun theSeededRowHasTheTitlePreacherNameCoverAndDownloadRightAndOnlyDownloadsAreSeeded() {
        val db = migrated()
        try {
            runBlocking {
                val row = db.sermonDao().getById("s-downloaded")!!
                assertEquals("Faith", row.title)
                assertEquals("l-sermons", row.libraryId)
                assertEquals("Pastor Example", row.preacherName)
                assertEquals("h-s-downloaded", row.coverHash)
                assertEquals(true, row.canDownload)
                assertEquals(2_520_000L, row.durationMs)
                assertNotNull(row.detailFetchedAt)
                // Sermons that were only listed or opened are not seeded and their book rows are gone.
                assertEquals(false, db.sermonDao().exists("s-opened"))
                assertEquals(false, db.sermonDao().exists("s-listed"))
                assertEquals(null, db.bookDao().getById("s-opened"))
                assertEquals(emptyList<String>(), db.bookDao().getFiles("s-opened").map { it.id })
                // A downloaded book is not a sermon.
                assertEquals(false, db.sermonDao().exists("b-downloaded"))
                // The kept playback row is not a book in any list.
                assertEquals(listOf("Emma", "Persuasion"), db.bookDao().observeList().first().map { it.book.title }.sorted())
                assertEquals(listOf("Emma"), db.bookDao().observeList(status = BookStatus.DOWNLOADED).first().map { it.book.title })
                assertEquals(emptyList<String>(), db.bookDao().search("Faith").map { it.title })
            }
        } finally {
            db.close()
        }
    }
}
