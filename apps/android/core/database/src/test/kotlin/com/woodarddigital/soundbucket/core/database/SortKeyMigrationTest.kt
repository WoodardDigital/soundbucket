package com.woodarddigital.soundbucket.core.database

import android.content.Context
import androidx.room.Room
import androidx.room.testing.MigrationTestHelper
import androidx.sqlite.db.SimpleSQLiteQuery
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteProgram
import androidx.sqlite.db.SupportSQLiteQuery
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.woodarddigital.soundbucket.core.database.dao.AlbumDao
import com.woodarddigital.soundbucket.core.database.dao.AlbumSort
import com.woodarddigital.soundbucket.core.database.dao.BookDao
import com.woodarddigital.soundbucket.core.database.dao.BookSort
import com.woodarddigital.soundbucket.core.database.dao.BookStatus
import com.woodarddigital.soundbucket.core.database.dao.LikedSort
import com.woodarddigital.soundbucket.core.database.dao.TrackDao
import com.woodarddigital.soundbucket.core.database.dao.TrackSort
import com.woodarddigital.soundbucket.core.database.di.DatabaseModule
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Schema 8 (E3): sort keys instead of `CASE ... COLLATE NOCASE`, same order, served by an index. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SortKeyMigrationTest {
    private val name = "sortkey-migration.db"

    @get:Rule
    val helper = MigrationTestHelper(
        InstrumentationRegistry.getInstrumentation(),
        SoundBucketDatabase::class.java,
        emptyList(),
        FrameworkSQLiteOpenHelperFactory(),
    )

    // Mixed case, ties that differ only in case, non-ASCII (NOCASE leaves it alone), punctuation and an empty name.
    private val titles = listOf("beta", "Alpha", "alpha", "ALPHA", "Éclair", "eclair", "Zulu", "zebra", "_under", "10 Songs", "", "Ärger")

    private fun SupportSQLiteDatabase.seedV7() {
        titles.forEachIndexed { i, t ->
            val artist = titles[(i * 5) % titles.size]
            val year = if (i % 4 == 0) "NULL" else (1990 + i % 3).toString()
            execSQL(
                "INSERT INTO albums (id, libraryId, title, albumArtistId, albumArtistName, year, type, trackCount, durationMs, coverHash, addedAt) " +
                    "VALUES (?, 'lib', ?, 'ar', ?, $year, 'album', 1, 1000, NULL, ?)",
                arrayOf<Any?>("al$i", t, artist, 100 + i % 5),
            )
            execSQL(
                "INSERT INTO tracks (id, albumId, albumTitle, libraryId, disc, number, title, artistsJson, artistsText, albumArtistId, albumArtistName, durationMs, size, mime, coverHash, canDownload, genresJson) " +
                    "VALUES (?, ?, ?, 'lib', 1, ?, ?, '[]', ?, 'ar', ?, 1000, 1, 'audio/mpeg', NULL, 1, '[]')",
                arrayOf<Any?>("t$i", "al${i % 3}", titles[(i + 3) % titles.size], if (i % 2 == 0) null else i, t, artist, artist),
            )
            execSQL(
                "INSERT INTO books (id, libraryId, title, subtitle, authorsJson, narratorsJson, seriesJson, authorsText, durationMs, coverHash, addedAt) " +
                    "VALUES (?, 'blib', ?, NULL, '[]', '[]', '[]', ?, 1000, NULL, ?)",
                arrayOf<Any?>("b$i", t, artist, 100 + i % 5),
            )
            execSQL("INSERT INTO liked_track_ids (trackId, position) VALUES (?, ?)", arrayOf<Any?>("t$i", (i * 7) % titles.size))
        }
        execSQL(
            "INSERT INTO libraries (id, name, kind, role, canDownload, canUpload, owned, storageType, isPrivate, position, bookLayout) " +
                "VALUES ('blib', 'Books', 'book', 'member', 1, 0, 0, 's3', 0, 0, 'folders')",
        )
        execSQL("INSERT INTO book_files (id, itemId, idx, offsetMs, durationMs, size, downloadPath) VALUES ('f1', 'b1', 0, 0, 1000, 1, '/x')")
        execSQL("INSERT INTO progress (targetType, targetId, positionMs, durationMs, isFinished, clientUpdatedAt) VALUES ('book', 'b1', 5, 1000, 0, 9)")
        execSQL("INSERT INTO outbox (kind, payload, createdAt, attempts, nextAttemptAt) VALUES ('progress', '{}', 1, 0, 0)")
        execSQL(
            "INSERT INTO downloads (id, kind, targetId, title, state, totalBytes, doneBytes, fileCount, doneFiles, skipped, stale, gone, auto, addedAt) " +
                "VALUES ('book:b1', 'book', 'b1', 'T', 'complete', 1, 1, 1, 1, 0, 0, 0, 0, 1)",
        )
    }

    private fun SupportSQLiteDatabase.strings(sql: String): List<String> =
        query(sql).use { c -> generateSequence { if (c.moveToNext()) c.getString(0) else null }.toList() }

    @Test
    fun migratesSevenToEightFillingKeysAndKeepingEverything() {
        helper.createDatabase(name, 7).use { it.seedV7() }
        helper.runMigrationsAndValidate(name, 8, true, *DatabaseModule.MIGRATIONS).use { sql ->
            // every key is the Kotlin sortKey of its text, so rows written later sort with the migrated ones
            sql.query("SELECT title, titleKey, albumArtistName, artistKey FROM albums").use { c ->
                while (c.moveToNext()) {
                    assertEquals(sortKey(c.getString(0)), c.getString(1))
                    assertEquals(sortKey(c.getString(2)), c.getString(3))
                }
            }
            sql.query("SELECT title, titleKey, artistsText, artistKey, albumTitle, albumKey FROM tracks").use { c ->
                while (c.moveToNext()) for (i in 0..2) assertEquals(sortKey(c.getString(i * 2)), c.getString(i * 2 + 1))
            }
            sql.query("SELECT title, titleKey, authorsText, authorKey FROM books").use { c ->
                while (c.moveToNext()) {
                    assertEquals(sortKey(c.getString(0)), c.getString(1))
                    assertEquals(sortKey(c.getString(2)), c.getString(3))
                }
            }
            fun count(table: String) = sql.query("SELECT COUNT(*) FROM $table").use { it.moveToFirst(); it.getInt(0) }
            assertEquals(titles.size, count("albums"))
            assertEquals(titles.size, count("tracks"))
            assertEquals(titles.size, count("books"))
            assertEquals(1, count("book_files"))
            assertEquals(1, count("progress"))
            assertEquals(1, count("outbox"))
            assertEquals(1, count("downloads"))
            assertEquals(titles.size, count("liked_track_ids"))
            val indexes = sql.strings("SELECT name FROM sqlite_master WHERE type = 'index'")
            listOf("index_albums_title", "index_albums_albumArtistName", "index_tracks_title", "index_books_title").forEach { assertFalse(it, it in indexes) }
            listOf("index_albums_titleKey", "index_albums_artistKey", "index_tracks_titleKey", "index_tracks_albumKey", "index_books_authorKey").forEach { assertTrue(it, it in indexes) }
        }
    }

    /** The v7 list queries, verbatim, to compare against. */
    private fun oldAlbumIds(sql: SupportSQLiteDatabase, sort: String, desc: Int) = sql.strings(
        """
        SELECT id FROM albums ORDER BY
          CASE WHEN '$sort' = 'added' AND $desc = 0 THEN addedAt END ASC,
          CASE WHEN '$sort' = 'added' AND $desc = 1 THEN addedAt END DESC,
          CASE WHEN '$sort' = 'title' AND $desc = 0 THEN title END COLLATE NOCASE ASC,
          CASE WHEN '$sort' = 'title' AND $desc = 1 THEN title END COLLATE NOCASE DESC,
          CASE WHEN '$sort' = 'artist' AND $desc = 0 THEN albumArtistName END COLLATE NOCASE ASC,
          CASE WHEN '$sort' = 'artist' AND $desc = 1 THEN albumArtistName END COLLATE NOCASE DESC,
          CASE WHEN '$sort' = 'year' AND $desc = 0 THEN year END ASC,
          CASE WHEN '$sort' = 'year' AND $desc = 1 THEN year END DESC,
          title COLLATE NOCASE ASC, id ASC
        """,
    )

    private fun oldTrackIds(sql: SupportSQLiteDatabase, sort: String, desc: Int) = sql.strings(
        """
        SELECT t.id FROM tracks t LEFT JOIN albums a ON a.id = t.albumId ORDER BY
          CASE WHEN '$sort' = 'title' AND $desc = 0 THEN t.title END COLLATE NOCASE ASC,
          CASE WHEN '$sort' = 'title' AND $desc = 1 THEN t.title END COLLATE NOCASE DESC,
          CASE WHEN '$sort' = 'artist' AND $desc = 0 THEN t.artistsText END COLLATE NOCASE ASC,
          CASE WHEN '$sort' = 'artist' AND $desc = 1 THEN t.artistsText END COLLATE NOCASE DESC,
          CASE WHEN '$sort' = 'album' AND $desc = 0 THEN t.albumTitle END COLLATE NOCASE ASC,
          CASE WHEN '$sort' = 'album' AND $desc = 1 THEN t.albumTitle END COLLATE NOCASE DESC,
          CASE WHEN '$sort' = 'added' AND $desc = 0 THEN COALESCE(a.addedAt, 0) END ASC,
          CASE WHEN '$sort' = 'added' AND $desc = 1 THEN COALESCE(a.addedAt, 0) END DESC,
          t.albumTitle COLLATE NOCASE ASC, t.disc ASC, COALESCE(t.number, 0) ASC, t.title COLLATE NOCASE ASC, t.id ASC
        """,
    )

    private fun oldBookIds(sql: SupportSQLiteDatabase, sort: String, desc: Int) = sql.strings(
        """
        SELECT b.id FROM books b LEFT JOIN progress p ON p.targetType = 'book' AND p.targetId = b.id ORDER BY
          CASE WHEN '$sort' = 'added' AND $desc = 0 THEN b.addedAt END ASC,
          CASE WHEN '$sort' = 'added' AND $desc = 1 THEN b.addedAt END DESC,
          CASE WHEN '$sort' = 'title' AND $desc = 0 THEN b.title END COLLATE NOCASE ASC,
          CASE WHEN '$sort' = 'title' AND $desc = 1 THEN b.title END COLLATE NOCASE DESC,
          CASE WHEN '$sort' = 'author' AND $desc = 0 THEN b.authorsText END COLLATE NOCASE ASC,
          CASE WHEN '$sort' = 'author' AND $desc = 1 THEN b.authorsText END COLLATE NOCASE DESC,
          CASE WHEN '$sort' = 'progress' AND $desc = 0 THEN p.clientUpdatedAt END ASC,
          CASE WHEN '$sort' = 'progress' AND $desc = 1 THEN p.clientUpdatedAt END DESC,
          b.title COLLATE NOCASE ASC, b.id ASC
        """,
    )

    private fun oldLikedIds(sql: SupportSQLiteDatabase, sort: String, desc: Int) = sql.strings(
        """
        SELECT t.id FROM liked_track_ids l JOIN tracks t ON t.id = l.trackId ORDER BY
          CASE WHEN '$sort' = 'liked' AND $desc = 1 THEN l.position END ASC,
          CASE WHEN '$sort' = 'liked' AND $desc = 0 THEN l.position END DESC,
          CASE WHEN '$sort' = 'title' AND $desc = 0 THEN t.title END COLLATE NOCASE ASC,
          CASE WHEN '$sort' = 'title' AND $desc = 1 THEN t.title END COLLATE NOCASE DESC,
          CASE WHEN '$sort' = 'artist' AND $desc = 0 THEN t.artistsText END COLLATE NOCASE ASC,
          CASE WHEN '$sort' = 'artist' AND $desc = 1 THEN t.artistsText END COLLATE NOCASE DESC,
          CASE WHEN '$sort' = 'album' AND $desc = 0 THEN t.albumTitle END COLLATE NOCASE ASC,
          CASE WHEN '$sort' = 'album' AND $desc = 1 THEN t.albumTitle END COLLATE NOCASE DESC,
          l.position ASC, t.id ASC
        """,
    )

    @Test
    fun migratedListsSortExactlyAsTheOldQueries() {
        helper.createDatabase(name, 7).use { it.seedV7() }
        helper.runMigrationsAndValidate(name, 8, true, *DatabaseModule.MIGRATIONS).close()
        val context = ApplicationProvider.getApplicationContext<Context>()
        val db = Room.databaseBuilder(context, SoundBucketDatabase::class.java, name).addMigrations(*DatabaseModule.MIGRATIONS).build()
        try {
            // rows written through Room after the upgrade compute their keys in Kotlin; they must interleave correctly
            runBlocking {
                db.albumDao().upsertAlbum(album("new1", title = "ALPHA", addedAt = 102))
                db.albumDao().upsertAlbum(album("new2", title = "éclair", addedAt = 103))
            }
            val sql = db.openHelper.writableDatabase
            runBlocking {
                for (desc in listOf(false, true)) {
                    val d = if (desc) 1 else 0
                    for (s in AlbumSort.entries) {
                        assertEquals("albums $s desc=$desc", oldAlbumIds(sql, s.name.lowercase(), d), db.albumDao().observeList(sort = s, descending = desc).first().map { it.id })
                    }
                    for (s in TrackSort.entries) {
                        assertEquals("tracks $s desc=$desc", oldTrackIds(sql, s.name.lowercase(), d), db.trackDao().observeList(sort = s, descending = desc).first().map { it.id })
                    }
                    for (s in BookSort.entries) {
                        assertEquals("books $s desc=$desc", oldBookIds(sql, s.name.lowercase(), d), db.bookDao().observeList(sort = s, descending = desc).first().map { it.book.id })
                    }
                    for (s in LikedSort.entries) {
                        assertEquals("liked $s desc=$desc", oldLikedIds(sql, s.name.lowercase(), d), db.likesDao().observeTracks(sort = s, descending = desc).first().map { it.id })
                    }
                }
                // limit and filters still apply
                assertEquals(3, db.albumDao().observeList(sort = AlbumSort.TITLE, limit = 3).first().size)
                val found = db.albumDao().observeList(query = "alpha", sort = AlbumSort.TITLE).first()
                assertTrue(found.map { it.id }.containsAll(listOf("al1", "al2", "al3", "new1")))
                assertTrue(found.all { "alpha" in it.title.lowercase() || "alpha" in it.albumArtistName.lowercase() })
                assertTrue(db.albumDao().observeList(libraryId = "nope").first().isEmpty())
            }
        } finally {
            db.close()
        }
    }

    private fun plan(sql: SupportSQLiteDatabase, q: SupportSQLiteQuery): String {
        val explain = object : SupportSQLiteQuery {
            override val sql = "EXPLAIN QUERY PLAN " + q.sql
            override val argCount = q.argCount
            override fun bindTo(statement: SupportSQLiteProgram) = q.bindTo(statement)
        }
        return sql.query(explain).use { c -> generateSequence { if (c.moveToNext()) c.getString(c.getColumnIndexOrThrow("detail")) else null }.joinToString(" | ") }
    }

    @Test
    fun theListSortsAreServedByAnIndex() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val db = Room.inMemoryDatabaseBuilder(context, SoundBucketDatabase::class.java).build()
        try {
            val sql = db.openHelper.writableDatabase
            val queries = buildList {
                for (desc in listOf(false, true)) {
                    AlbumSort.entries.forEach { add("albums $it $desc" to AlbumDao.listQuery(null, null, it, desc, 50)) }
                    listOf(TrackSort.TITLE, TrackSort.ARTIST, TrackSort.ALBUM).forEach { add("tracks $it $desc" to TrackDao.listQuery(null, null, it, desc, 50)) }
                    listOf(BookSort.ADDED, BookSort.TITLE, BookSort.AUTHOR).forEach { add("books $it $desc" to BookDao.listQuery(null, null, it, BookStatus.ALL, desc, 50)) }
                }
            }
            // control: the v7 shape of the query does need a full sort, so the check below can tell the difference
            val old = SimpleSQLiteQuery("SELECT * FROM albums ORDER BY CASE WHEN ?1 = 'title' THEN title END COLLATE NOCASE ASC, id LIMIT 50", arrayOf<Any?>("title"))
            assertTrue(plan(sql, old).contains("USE TEMP B-TREE FOR ORDER BY"))
            for ((label, q) in queries) {
                val p = plan(sql, q)
                // a full sort shows as "USE TEMP B-TREE FOR ORDER BY"; ordering ties within one key ("RIGHT PART") is fine
                assertFalse("$label: $p", p.contains("USE TEMP B-TREE FOR ORDER BY"))
            }
        } finally {
            db.close()
        }
    }

    @Test
    fun sortKeyFoldsAsciiOnlyLikeNocase() {
        assertEquals("abc é ü _x 10", sortKey("ABC é ü _X 10"))
        assertEquals("Éclair", sortKey("ÉCLAIR"))
        val same = "already lower"
        assertTrue(same === sortKey(same))
        // the SQL version used by the migration agrees
        val context = ApplicationProvider.getApplicationContext<Context>()
        val db = Room.inMemoryDatabaseBuilder(context, SoundBucketDatabase::class.java).build()
        try {
            val s = db.openHelper.writableDatabase
            for (t in titles + "MiXeD Case ÄÖÜ") {
                s.query(SimpleSQLiteQuery("SELECT ${sortKeySql("v")} FROM (SELECT ? AS v)", arrayOf<Any?>(t))).use {
                    it.moveToFirst()
                    assertEquals(sortKey(t), it.getString(0))
                }
            }
        } finally {
            db.close()
        }
    }
}
