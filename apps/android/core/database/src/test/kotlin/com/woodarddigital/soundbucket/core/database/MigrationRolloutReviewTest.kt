package com.woodarddigital.soundbucket.core.database

import androidx.room.testing.MigrationTestHelper
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory
import androidx.test.platform.app.InstrumentationRegistry
import com.woodarddigital.soundbucket.core.database.di.DatabaseModule
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Review: the rollout order is "server first, then the app". An installed 0.3.1 (Room v5) refreshes `/api/me` from the
 * upgraded server before it is updated, and stores the sermons library as `kind = 'sermon'`, `bookLayout = 'folders'`
 * (0.3.1 writes both fields as sent). `MIGRATION_5_6` finds sermon books through `bookLayout = 'sermons'` only, so on
 * that database it must still move a downloaded sermon into `sermons` and drop the undownloaded cached ones.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class MigrationRolloutReviewTest {
    private val name = "migration-rollout-review.db"

    @get:Rule
    val helper = MigrationTestHelper(
        InstrumentationRegistry.getInstrumentation(),
        SoundBucketDatabase::class.java,
        emptyList(),
        FrameworkSQLiteOpenHelperFactory(),
    )

    @Test
    fun fiveToSevenAfterTheServerAlreadySentKindSermon() {
        helper.createDatabase(name, 5).use { sql ->
            // What 0.3.1 holds after one `/api/me` from the upgraded server.
            sql.execSQL(
                "INSERT INTO libraries (id, name, kind, role, canDownload, canUpload, owned, storageType, isPrivate, position, bookLayout) " +
                    "VALUES ('l-sermons', 'Messages', 'sermon', 'member', 1, 0, 0, 's3', 0, 0, 'folders')",
            )
            // Cached by the 0.3.1 Sermons tab (through the books cache) before the server was upgraded.
            for (id in listOf("s-down", "s-cached")) {
                sql.execSQL(
                    "INSERT INTO books (id, libraryId, title, subtitle, authorsJson, narratorsJson, seriesJson, authorsText, durationMs, coverHash, addedAt) " +
                        "VALUES ('$id', 'l-sermons', '$id', NULL, '[]', '[]', '[]', 'Pastor Example', 1000, NULL, 1)",
                )
            }
            sql.execSQL(
                "INSERT INTO downloads (id, kind, targetId, title, subtitle, coverHash, state, totalBytes, doneBytes, fileCount, doneFiles, skipped, error, errorCode, note, stale, gone, auto, podcastId, contentHash, addedAt, finishedAt) " +
                    "VALUES ('book:s-down', 'book', 's-down', 'Faith', NULL, NULL, 'complete', 10, 10, 1, 1, 0, NULL, NULL, NULL, 0, 0, 0, NULL, NULL, 1, 2)",
            )
        }
        helper.runMigrationsAndValidate(name, 7, true, *DatabaseModule.MIGRATIONS).use { sql ->
            fun ids(query: String) = sql.query(query).use { c ->
                generateSequence { if (c.moveToNext()) c.getString(0) else null }.toList().sorted()
            }
            // The downloaded sermon gets its row in the sermons cache (Downloaded filter, offline list).
            assertEquals(listOf("s-down"), ids("SELECT id FROM sermons"))
            // The undownloaded cached sermon leaves the books cache.
            assertEquals(listOf("s-down"), ids("SELECT id FROM books"))
        }
    }
}
