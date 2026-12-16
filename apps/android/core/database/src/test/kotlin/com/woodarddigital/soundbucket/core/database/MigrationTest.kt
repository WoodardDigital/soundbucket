package com.woodarddigital.soundbucket.core.database

import android.content.Context
import androidx.room.Room
import androidx.room.testing.MigrationTestHelper
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.woodarddigital.soundbucket.core.database.di.DatabaseModule
import com.woodarddigital.soundbucket.core.database.entity.PlaylistAliasEntity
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
 * The exported schemas (core/database/schemas) are test assets. To add a migration: bump the version, add a `Migration`
 * to `DatabaseModule.MIGRATIONS`, create `N-1 -> N` here with `helper.runMigrationsAndValidate`, and commit the new
 * schema JSON that the build exports.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class MigrationTest {
    private val name = "migration-test.db"

    @get:Rule
    val helper = MigrationTestHelper(
        InstrumentationRegistry.getInstrumentation(),
        SoundBucketDatabase::class.java,
        emptyList(),
        FrameworkSQLiteOpenHelperFactory(),
    )

    @Test
    fun opensVersionOneFromTheExportedSchema() {
        helper.createDatabase(name, 1).use { sql ->
            sql.execSQL("INSERT INTO sync_state (`key`, value) VALUES ('progressSince', '7')")
            sql.execSQL(
                "INSERT INTO outbox (kind, payload, createdAt, attempts, nextAttemptAt) VALUES ('progress', '{}', 1, 0, 0)",
            )
        }
        // Reopen through Room with every registered migration: validates the schema Room expects equals the exported v1.
        val context = ApplicationProvider.getApplicationContext<Context>()
        val db = Room.databaseBuilder(context, SoundBucketDatabase::class.java, name)
            .addMigrations(*DatabaseModule.MIGRATIONS)
            .build()
        try {
            runBlocking {
                assertEquals("7", db.syncStateDao().get("progressSince"))
                assertEquals(1, db.outboxDao().count())
            }
            assertNotNull(db.openHelper.writableDatabase)
        } finally {
            db.close()
        }
    }

    @Test
    fun migratesOneToTwoAndKeepsTheOldRows() {
        helper.createDatabase(name, 1).use { sql ->
            sql.execSQL("INSERT INTO sync_state (`key`, value) VALUES ('progressSince', '9')")
        }
        helper.runMigrationsAndValidate(name, 2, true, *DatabaseModule.MIGRATIONS).use { sql ->
            sql.execSQL(
                "INSERT INTO downloads (id, kind, targetId, title, state, totalBytes, doneBytes, fileCount, doneFiles, skipped, " +
                    "stale, gone, auto, addedAt) VALUES ('book:b1', 'book', 'b1', 'T', 'queued', 0, 0, 0, 0, 0, 0, 0, 0, 1)",
            )
            sql.query("SELECT value FROM sync_state WHERE `key` = 'progressSince'").use {
                assertTrue(it.moveToFirst())
                assertEquals("9", it.getString(0))
            }
            sql.query("SELECT COUNT(*) FROM downloads").use {
                it.moveToFirst()
                assertEquals(1, it.getInt(0))
            }
        }
    }

    @Test
    fun migratesTwoToThreeAndAddsThePlaylistAliases() {
        helper.createDatabase(name, 2).use { sql ->
            sql.execSQL(
                "INSERT INTO playlists (id, name, trackCount, durationMs, updatedAt, kind, unavailableCount) " +
                    "VALUES ('p-real', 'Mix', 0, 0, 1, 'manual', 0)",
            )
            sql.execSQL(
                "INSERT INTO outbox (kind, payload, createdAt, attempts, nextAttemptAt) VALUES ('op', '{}', 1, 0, 0)",
            )
        }
        helper.runMigrationsAndValidate(name, 3, true, *DatabaseModule.MIGRATIONS).close()
        // Through Room: the old rows are there and an alias resolves the playlist for its local id.
        val context = ApplicationProvider.getApplicationContext<Context>()
        val db = Room.databaseBuilder(context, SoundBucketDatabase::class.java, name)
            .addMigrations(*DatabaseModule.MIGRATIONS)
            .build()
        try {
            runBlocking {
                assertEquals(1, db.outboxDao().count())
                db.playlistDao().upsertAlias(PlaylistAliasEntity("local-1", "p-real", 5))
                assertEquals("p-real", db.playlistDao().aliasFor("local-1"))
                assertEquals("Mix", db.playlistDao().observeResolved("local-1").first()!!.name)
            }
        } finally {
            db.close()
        }
    }

    @Test
    fun migratesThreeToFourAndAddsTheArtistCoverColumns() {
        helper.createDatabase(name, 3).use { sql ->
            sql.execSQL(
                "INSERT INTO artists (id, libraryId, name, albumCount, trackCount) VALUES ('ar1', 'lib', 'Nina', 2, 21)",
            )
        }
        helper.runMigrationsAndValidate(name, 4, true, *DatabaseModule.MIGRATIONS).use { sql ->
            sql.query("SELECT name, albumCount, coverAlbumId, coverHash FROM artists WHERE id = 'ar1'").use {
                assertTrue(it.moveToFirst())
                assertEquals("Nina", it.getString(0))
                assertEquals(2, it.getInt(1))
                assertTrue(it.isNull(2))
                assertTrue(it.isNull(3))
            }
            sql.execSQL("UPDATE artists SET coverAlbumId = 'al1', coverHash = 'h1' WHERE id = 'ar1'")
        }
        // Through Room: the migrated row reads back with the new fields and takes a cover on the next upsert.
        val context = ApplicationProvider.getApplicationContext<Context>()
        val db = Room.databaseBuilder(context, SoundBucketDatabase::class.java, name)
            .addMigrations(*DatabaseModule.MIGRATIONS)
            .build()
        try {
            runBlocking {
                val row = db.artistDao().getById("ar1")!!
                assertEquals("al1", row.coverAlbumId)
                assertEquals("h1", row.coverHash)
                db.artistDao().upsertAll(listOf(row.copy(coverAlbumId = null, coverHash = null)))
                assertEquals(null, db.artistDao().getById("ar1")!!.coverAlbumId)
            }
        } finally {
            db.close()
        }
    }

    @Test
    fun migratesFourToFiveAndAddsTheLibraryBookLayout() {
        helper.createDatabase(name, 4).use { sql ->
            sql.execSQL(
                "INSERT INTO libraries (id, name, kind, role, canDownload, canUpload, owned, storageType, isPrivate, position) " +
                    "VALUES ('l1', 'Sermons', 'book', 'library_admin', 1, 1, 1, 'gdrive', 1, 0)",
            )
        }
        helper.runMigrationsAndValidate(name, 5, true, *DatabaseModule.MIGRATIONS).use { sql ->
            sql.query("SELECT name, bookLayout FROM libraries WHERE id = 'l1'").use {
                assertTrue(it.moveToFirst())
                assertEquals("Sermons", it.getString(0))
                assertTrue(it.isNull(1))
            }
        }
    }

    @Test
    fun migratesFiveToSixAddsTheSermonTablesAndDropsCachedSermonBooks() {
        helper.createDatabase(name, 5).use { sql ->
            val lib = "INSERT INTO libraries (id, name, kind, role, canDownload, canUpload, owned, storageType, isPrivate, position, bookLayout) VALUES "
            sql.execSQL(lib + "('l-sermons', 'Messages', 'book', 'member', 1, 0, 0, 's3', 0, 0, 'sermons')")
            sql.execSQL(lib + "('l-books', 'Books', 'book', 'member', 1, 0, 0, 's3', 0, 1, 'folders')")
            sql.execSQL(lib + "('l-old', 'Old', 'book', 'member', 1, 0, 0, 's3', 0, 2, NULL)")
            for ((id, library) in listOf("sermon-1" to "l-sermons", "sermon-2" to "l-sermons", "book-1" to "l-books", "book-2" to "l-old", "orphan" to "l-gone")) {
                sql.execSQL(
                    "INSERT INTO books (id, libraryId, title, subtitle, authorsJson, narratorsJson, seriesJson, authorsText, durationMs, coverHash, addedAt) " +
                        "VALUES ('$id', '$library', '$id', NULL, '[]', '[]', '[]', '', 1000, NULL, 1)",
                )
                sql.execSQL("INSERT INTO book_files (id, itemId, idx, offsetMs, durationMs, size, downloadPath) VALUES ('f-$id', '$id', 0, 0, 1000, 10, '')")
                sql.execSQL("INSERT INTO book_chapters (itemId, idx, startMs, endMs, title) VALUES ('$id', 0, 0, 1000, 'c')")
            }
            sql.execSQL("INSERT INTO progress (targetType, targetId, positionMs, durationMs, isFinished, clientUpdatedAt) VALUES ('book', 'sermon-1', 5, 1000, 0, 9)")
            sql.execSQL("INSERT INTO cache_meta (`key`, fetchedAt) VALUES ('books:list:all:added:desc:all:', 1)")
            sql.execSQL("INSERT INTO cache_meta (`key`, fetchedAt) VALUES ('album:a1', 1)")
        }
        helper.runMigrationsAndValidate(name, 6, true, *DatabaseModule.MIGRATIONS).use { sql ->
            fun ids(query: String) = sql.query(query).use { c ->
                generateSequence { if (c.moveToNext()) c.getString(0) else null }.toList().sorted()
            }
            // Only the sermons library's cached books (with their files and chapters) are gone.
            assertEquals(listOf("book-1", "book-2", "orphan"), ids("SELECT id FROM books"))
            assertEquals(listOf("book-1", "book-2", "orphan"), ids("SELECT itemId FROM book_files"))
            assertEquals(listOf("book-1", "book-2", "orphan"), ids("SELECT itemId FROM book_chapters"))
            // Progress is kept (the player and the outbox own it), the book list cache is reset, other caches stay.
            assertEquals(listOf("sermon-1"), ids("SELECT targetId FROM progress"))
            assertEquals(listOf("album:a1"), ids("SELECT `key` FROM cache_meta"))
            // The new tables exist and take rows.
            sql.execSQL(
                "INSERT INTO sermons (id, libraryId, title, preacherId, preacherName, seriesId, seriesName, seriesPosition, preachedOn, durationMs, coverHash, addedAt) " +
                    "VALUES ('x', 'l-sermons', 'T', 'p', 'Pastor Example', NULL, NULL, NULL, '1985', 1000, NULL, 1)",
            )
            sql.execSQL("INSERT INTO sermon_list_members (listKey, sermonId, position) VALUES ('k', 'x', 0)")
            assertEquals(listOf("x"), ids("SELECT id FROM sermons"))
        }
        // Through Room: the migrated database opens against the v6 schema, lists sermons, and Books stays sermon free.
        val context = ApplicationProvider.getApplicationContext<Context>()
        val db = Room.databaseBuilder(context, SoundBucketDatabase::class.java, name)
            .addMigrations(*DatabaseModule.MIGRATIONS)
            .build()
        try {
            runBlocking {
                val rows = db.sermonDao().observeList().first()
                assertEquals(listOf("x"), rows.map { it.sermon.id })
                assertEquals("Pastor Example", rows.single().sermon.preacherName)
                assertEquals(listOf("book-1", "book-2", "orphan"), db.bookDao().observeList().first().map { it.book.id }.sorted())
            }
        } finally {
            db.close()
        }
    }

    @Test
    fun migratesSixToSevenConvertsLegacySermonLibrariesAndKeepsTheirData() {
        helper.createDatabase(name, 6).use { sql ->
            val lib = "INSERT INTO libraries (id, name, kind, role, canDownload, canUpload, owned, storageType, isPrivate, position, bookLayout) VALUES "
            sql.execSQL(lib + "('l-sermons', 'Messages', 'book', 'member', 1, 0, 0, 's3', 0, 0, 'sermons')")
            sql.execSQL(lib + "('l-books', 'Books', 'book', 'member', 1, 0, 0, 's3', 0, 1, 'folders')")
            sql.execSQL(lib + "('l-old', 'Old', 'book', 'member', 1, 0, 0, 's3', 0, 2, NULL)")
            sql.execSQL(lib + "('l-music', 'Music', 'music', 'member', 1, 0, 0, 's3', 0, 3, 'sermons')")
            sql.execSQL(
                "INSERT INTO sermons (id, libraryId, title, preacherId, preacherName, seriesId, seriesName, seriesPosition, preachedOn, durationMs, coverHash, addedAt) " +
                    "VALUES ('s1', 'l-sermons', 'Faith', 'p', 'Pastor Example', NULL, NULL, NULL, '1985', 1000, NULL, 1)",
            )
            sql.execSQL("INSERT INTO sermon_list_members (listKey, sermonId, position) VALUES ('k', 's1', 0)")
            sql.execSQL("INSERT INTO progress (targetType, targetId, positionMs, durationMs, isFinished, clientUpdatedAt) VALUES ('book', 's1', 5, 1000, 0, 9)")
        }
        helper.runMigrationsAndValidate(name, 7, true, *DatabaseModule.MIGRATIONS).use { sql ->
            fun kinds() = sql.query("SELECT id, kind FROM libraries").use { c ->
                generateSequence { if (c.moveToNext()) c.getString(0) to c.getString(1) else null }.toMap()
            }
            assertEquals(mapOf("l-sermons" to "sermon", "l-books" to "book", "l-old" to "book", "l-music" to "music"), kinds())
            fun count(table: String) = sql.query("SELECT COUNT(*) FROM $table").use { it.moveToFirst(); it.getInt(0) }
            assertEquals(1, count("sermons"))
            assertEquals(1, count("sermon_list_members"))
            assertEquals(1, count("progress"))
        }
    }

    @Test
    fun migratesFourToSevenKeepingADownloadedSermon() {
        helper.createDatabase(name, 4).use { sql ->
            sql.execSQL(
                "INSERT INTO libraries (id, name, kind, role, canDownload, canUpload, owned, storageType, isPrivate, position) " +
                    "VALUES ('l-sermons', 'Messages', 'book', 'member', 1, 0, 0, 's3', 0, 0)",
            )
        }
        // v4 has no layout column: the library is set as a sermons one on the v5 database, as /api/me would have.
        helper.runMigrationsAndValidate(name, 5, true, *DatabaseModule.MIGRATIONS).use { sql ->
            sql.execSQL("UPDATE libraries SET bookLayout = 'sermons' WHERE id = 'l-sermons'")
            sql.execSQL(
                "INSERT INTO books (id, libraryId, title, subtitle, authorsJson, narratorsJson, seriesJson, authorsText, durationMs, coverHash, addedAt) " +
                    "VALUES ('s-down', 'l-sermons', 'Faith', NULL, '[]', '[]', '[]', 'Pastor Example', 1000, NULL, 1)",
            )
            sql.execSQL("INSERT INTO progress (targetType, targetId, positionMs, durationMs, isFinished, clientUpdatedAt) VALUES ('book', 's-down', 5, 1000, 0, 9)")
            sql.execSQL(
                "INSERT INTO downloads (id, kind, targetId, title, subtitle, coverHash, state, totalBytes, doneBytes, fileCount, doneFiles, skipped, error, errorCode, note, stale, gone, auto, podcastId, contentHash, addedAt, finishedAt) " +
                    "VALUES ('book:s-down', 'book', 's-down', 'Faith', NULL, NULL, 'complete', 10, 10, 1, 1, 0, NULL, NULL, NULL, 0, 0, 0, NULL, NULL, 1, 2)",
            )
        }
        helper.runMigrationsAndValidate(name, 7, true, *DatabaseModule.MIGRATIONS).use { sql ->
            sql.query("SELECT kind FROM libraries WHERE id = 'l-sermons'").use { assertTrue(it.moveToFirst()); assertEquals("sermon", it.getString(0)) }
            sql.query("SELECT title, preacherName FROM sermons WHERE id = 's-down'").use {
                assertTrue(it.moveToFirst())
                assertEquals("Faith", it.getString(0))
                assertEquals("Pastor Example", it.getString(1))
            }
            sql.query("SELECT state FROM downloads WHERE targetId = 's-down'").use { assertTrue(it.moveToFirst()); assertEquals("complete", it.getString(0)) }
            sql.query("SELECT positionMs FROM progress WHERE targetId = 's-down'").use { assertTrue(it.moveToFirst()); assertEquals(5, it.getInt(0)) }
        }
        val context = ApplicationProvider.getApplicationContext<Context>()
        val db = Room.databaseBuilder(context, SoundBucketDatabase::class.java, name).addMigrations(*DatabaseModule.MIGRATIONS).build()
        try {
            runBlocking {
                assertEquals(listOf("s-down"), db.sermonDao().observeList().first().map { it.sermon.id })
                assertTrue(db.bookDao().observeList().first().isEmpty())
            }
        } finally {
            db.close()
        }
    }

    @Test
    fun everyMigrationEndsAtTheCurrentVersion() {
        // A gap in the chain (a schema bump without a migration) fails here instead of on a user's phone.
        val context = ApplicationProvider.getApplicationContext<Context>()
        val memory = Room.inMemoryDatabaseBuilder(context, SoundBucketDatabase::class.java).build()
        val version = memory.openHelper.writableDatabase.version
        memory.close()
        var at = 1
        for (m in DatabaseModule.MIGRATIONS.sortedBy { it.startVersion }) {
            assertEquals(at, m.startVersion)
            at = m.endVersion
        }
        assertEquals(version, at)
    }
}
