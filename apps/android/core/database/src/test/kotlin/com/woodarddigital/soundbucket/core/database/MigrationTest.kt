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
