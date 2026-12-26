package com.woodarddigital.soundbucket.core.database

import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

/** v1 -> v2 (A3): the download records, their files, the user-deleted tombstones and the auto-download rules. */
internal val MIGRATION_1_2 = object : Migration(1, 2) {
    override fun migrate(db: SupportSQLiteDatabase) {
        listOf(
        "CREATE TABLE IF NOT EXISTS `downloads` (`id` TEXT NOT NULL, `kind` TEXT NOT NULL, `targetId` TEXT NOT NULL, `title` TEXT NOT NULL, `subtitle` TEXT, `coverHash` TEXT, `state` TEXT NOT NULL, `totalBytes` INTEGER NOT NULL, `doneBytes` INTEGER NOT NULL, `fileCount` INTEGER NOT NULL, `doneFiles` INTEGER NOT NULL, `skipped` INTEGER NOT NULL, `error` TEXT, `errorCode` TEXT, `note` TEXT, `stale` INTEGER NOT NULL, `gone` INTEGER NOT NULL, `auto` INTEGER NOT NULL, `podcastId` TEXT, `contentHash` TEXT, `addedAt` INTEGER NOT NULL, `finishedAt` INTEGER, PRIMARY KEY(`id`))",
        "CREATE INDEX IF NOT EXISTS `index_downloads_kind` ON `downloads` (`kind`)",
        "CREATE INDEX IF NOT EXISTS `index_downloads_state` ON `downloads` (`state`)",
        "CREATE INDEX IF NOT EXISTS `index_downloads_podcastId` ON `downloads` (`podcastId`)",
        "CREATE TABLE IF NOT EXISTS `download_files` (`fileKey` TEXT NOT NULL, `kind` TEXT NOT NULL, `ownerId` TEXT NOT NULL, `fileId` TEXT, `path` TEXT NOT NULL, `urlPath` TEXT NOT NULL, `size` INTEGER NOT NULL, `bytesDone` INTEGER NOT NULL, `etag` TEXT, `state` TEXT NOT NULL, `errorCode` TEXT, `mime` TEXT, `needsAudioPrep` INTEGER NOT NULL, `attempts` INTEGER NOT NULL, PRIMARY KEY(`fileKey`))",
        "CREATE INDEX IF NOT EXISTS `index_download_files_state` ON `download_files` (`state`)",
        "CREATE TABLE IF NOT EXISTS `download_members` (`downloadId` TEXT NOT NULL, `fileKey` TEXT NOT NULL, `position` INTEGER NOT NULL, PRIMARY KEY(`downloadId`, `fileKey`), FOREIGN KEY(`downloadId`) REFERENCES `downloads`(`id`) ON UPDATE NO ACTION ON DELETE CASCADE )",
        "CREATE INDEX IF NOT EXISTS `index_download_members_fileKey` ON `download_members` (`fileKey`)",
        "CREATE TABLE IF NOT EXISTS `download_tombstones` (`key` TEXT NOT NULL, `podcastId` TEXT, `at` INTEGER NOT NULL, PRIMARY KEY(`key`))",
        "CREATE INDEX IF NOT EXISTS `index_download_tombstones_podcastId_at` ON `download_tombstones` (`podcastId`, `at`)",
        "CREATE TABLE IF NOT EXISTS `auto_rules` (`id` TEXT NOT NULL, `kind` TEXT NOT NULL, `targetId` TEXT NOT NULL, `title` TEXT NOT NULL, `keepCount` INTEGER NOT NULL, `deletePlayedDays` INTEGER DEFAULT NULL, `createdAt` INTEGER NOT NULL, PRIMARY KEY(`id`))",
        "CREATE INDEX IF NOT EXISTS `index_auto_rules_kind` ON `auto_rules` (`kind`)",
        ).forEach(db::execSQL)
    }
}

/** v2 -> v3: the local-to-server id of each playlist made offline, so screens and writes holding the local id follow it. */
internal val MIGRATION_2_3 = object : Migration(2, 3) {
    override fun migrate(db: SupportSQLiteDatabase) {
        listOf(
            "CREATE TABLE IF NOT EXISTS `playlist_aliases` (`localId` TEXT NOT NULL, `serverId` TEXT NOT NULL, `createdAt` INTEGER NOT NULL, PRIMARY KEY(`localId`))",
            "CREATE INDEX IF NOT EXISTS `index_playlist_aliases_serverId` ON `playlist_aliases` (`serverId`)",
        ).forEach(db::execSQL)
    }
}

/** v3 -> v4: an artist's cover (the album whose art stands in for them) and its hash. Old rows read null until the next refresh. */
internal val MIGRATION_3_4 = object : Migration(3, 4) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE `artists` ADD COLUMN `coverAlbumId` TEXT DEFAULT NULL")
        db.execSQL("ALTER TABLE `artists` ADD COLUMN `coverHash` TEXT DEFAULT NULL")
    }
}

/**
 * v4 -> v5: a library's book layout, so the Sermons tab and the Books filter know which libraries hold sermons.
 * Old rows read null (folders) until the next `GET /api/me` replaces them.
 */
internal val MIGRATION_4_5 = object : Migration(4, 5) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE `libraries` ADD COLUMN `bookLayout` TEXT DEFAULT NULL")
    }
}

/**
 * v5 -> v6: the Sermons section gets its own cache (`sermons`, plus `sermon_list_members` which remembers what each list
 * query loaded so a first-page refresh can prune). Book rows cached from a sermons library are dropped (with their files
 * and chapters): sermons used to be listed through the books cache and must never show in Books. The Sermons list and
 * detail repopulate what they need on the next refresh. A sermons library is matched by the old layout or by
 * `kind = 'sermon'`: a v5 app that refreshed `/api/me` from an upgraded server already cached the new kind.
 */
internal val MIGRATION_5_6 = object : Migration(5, 6) {
    override fun migrate(db: SupportSQLiteDatabase) {
        val downloaded = "SELECT `targetId` FROM `downloads` WHERE `kind` = 'book'"
        val sermonBooks = "SELECT b.`id` FROM `books` b JOIN `libraries` l ON l.`id` = b.`libraryId` WHERE (l.`bookLayout` = 'sermons' OR l.`kind` = 'sermon')"
        listOf(
            "CREATE TABLE IF NOT EXISTS `sermons` (`id` TEXT NOT NULL, `libraryId` TEXT NOT NULL, `title` TEXT NOT NULL, `preacherId` TEXT, `preacherName` TEXT, `seriesId` TEXT, `seriesName` TEXT, `seriesPosition` REAL, `preachedOn` TEXT, `durationMs` INTEGER, `coverHash` TEXT, `addedAt` INTEGER NOT NULL, `canDownload` INTEGER, `detailFetchedAt` INTEGER, PRIMARY KEY(`id`))",
            "CREATE INDEX IF NOT EXISTS `index_sermons_libraryId` ON `sermons` (`libraryId`)",
            "CREATE INDEX IF NOT EXISTS `index_sermons_preacherId` ON `sermons` (`preacherId`)",
            "CREATE INDEX IF NOT EXISTS `index_sermons_seriesId` ON `sermons` (`seriesId`)",
            "CREATE INDEX IF NOT EXISTS `index_sermons_preachedOn` ON `sermons` (`preachedOn`)",
            "CREATE INDEX IF NOT EXISTS `index_sermons_addedAt` ON `sermons` (`addedAt`)",
            "CREATE TABLE IF NOT EXISTS `sermon_list_members` (`listKey` TEXT NOT NULL, `sermonId` TEXT NOT NULL, `position` INTEGER NOT NULL, PRIMARY KEY(`listKey`, `sermonId`))",
            "CREATE INDEX IF NOT EXISTS `index_sermon_list_members_sermonId` ON `sermon_list_members` (`sermonId`)",
            // A downloaded sermon stays playable offline: keep its playback rows (the player and the download planner
            // read them) and seed its `sermons` row from them, so Downloads and the Downloaded filter still know it.
            // The preacher id comes back with the next list refresh; the name is the book's author text.
            "INSERT OR IGNORE INTO `sermons` (`id`, `libraryId`, `title`, `preacherId`, `preacherName`, `seriesId`, `seriesName`, `seriesPosition`, `preachedOn`, `durationMs`, `coverHash`, `addedAt`, `canDownload`, `detailFetchedAt`) " +
                "SELECT b.`id`, b.`libraryId`, b.`title`, NULL, NULLIF(b.`authorsText`, ''), NULL, NULL, NULL, NULL, b.`durationMs`, b.`coverHash`, b.`addedAt`, b.`canDownload`, b.`detailFetchedAt` " +
                "FROM `books` b JOIN `libraries` l ON l.`id` = b.`libraryId` WHERE (l.`bookLayout` = 'sermons' OR l.`kind` = 'sermon') AND b.`id` IN ($downloaded)",
            // Children first: do not rely on the foreign-key cascade during a migration.
            "DELETE FROM `book_files` WHERE `itemId` IN ($sermonBooks) AND `itemId` NOT IN ($downloaded)",
            "DELETE FROM `book_chapters` WHERE `itemId` IN ($sermonBooks) AND `itemId` NOT IN ($downloaded)",
            "DELETE FROM `books` WHERE `libraryId` IN (SELECT `id` FROM `libraries` WHERE `bookLayout` = 'sermons' OR `kind` = 'sermon') AND `id` NOT IN ($downloaded)",
            // The cached list pages of the book lists are stale now, so the next open refetches them.
            "DELETE FROM `cache_meta` WHERE `key` LIKE 'books:list:%'",
            "DELETE FROM `sync_state` WHERE `key` LIKE 'offset:books:list:%'",
        ).forEach(db::execSQL)
    }
}

/**
 * v6 -> v7: sermon libraries are `kind = 'sermon'` (they were `book` + `bookLayout = 'sermons'`). Only the `libraries`
 * table stores a library kind; sermon rows, downloads, progress and list members are keyed by item id and stay as they
 * are. The `bookLayout` column is kept (it reads `folders`/null/`sermons` and nothing queries it any more).
 */
internal val MIGRATION_6_7 = object : Migration(6, 7) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("UPDATE `libraries` SET `kind` = 'sermon' WHERE `kind` = 'book' AND `bookLayout` = 'sermons'")
    }
}

/**
 * v7 -> v8: sort-key columns so the library lists sort on a plain index (they sorted with `CASE ... COLLATE NOCASE`, which
 * no index can serve, so every list query and every re-run after a sync sorted the whole table). The keys are filled
 * from the text they shadow ([sortKey] semantics), so existing rows sort exactly as before. The binary `title` and
 * `albumArtistName` indexes go: every sort and search on them was case-insensitive, so nothing used them. No row is
 * removed or rewritten otherwise: downloads, progress and the outbox are untouched.
 */
internal val MIGRATION_7_8 = object : Migration(7, 8) {
    override fun migrate(db: SupportSQLiteDatabase) {
        fun keys(table: String, vararg pairs: Pair<String, String>) = buildList {
            pairs.forEach { (key, _) -> add("ALTER TABLE `$table` ADD COLUMN `$key` TEXT NOT NULL DEFAULT ''") }
            add("UPDATE `$table` SET " + pairs.joinToString(", ") { (key, source) -> "`$key` = ${sortKeySql(source)}" })
            pairs.forEach { (key, _) -> add("CREATE INDEX IF NOT EXISTS `index_${table}_$key` ON `$table` (`$key`)") }
        }
        (
            keys("albums", "titleKey" to "title", "artistKey" to "albumArtistName") +
                keys("tracks", "titleKey" to "title", "artistKey" to "artistsText", "albumKey" to "albumTitle") +
                keys("books", "titleKey" to "title", "authorKey" to "authorsText") +
                listOf(
                    "DROP INDEX IF EXISTS `index_albums_title`",
                    "DROP INDEX IF EXISTS `index_albums_albumArtistName`",
                    "DROP INDEX IF EXISTS `index_tracks_title`",
                    "DROP INDEX IF EXISTS `index_books_title`",
                )
            ).forEach(db::execSQL)
    }
}
