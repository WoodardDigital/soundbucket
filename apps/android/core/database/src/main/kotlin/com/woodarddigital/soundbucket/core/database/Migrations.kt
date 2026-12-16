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
