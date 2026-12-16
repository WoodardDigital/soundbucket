package com.woodarddigital.soundbucket.core.database

import androidx.room.Database
import androidx.room.RoomDatabase
import com.woodarddigital.soundbucket.core.database.dao.AlbumDao
import com.woodarddigital.soundbucket.core.database.dao.ArtistDao
import com.woodarddigital.soundbucket.core.database.dao.BookDao
import com.woodarddigital.soundbucket.core.database.dao.BookmarkDao
import com.woodarddigital.soundbucket.core.database.dao.CacheMetaDao
import com.woodarddigital.soundbucket.core.database.dao.DownloadDao
import com.woodarddigital.soundbucket.core.database.dao.GenreDao
import com.woodarddigital.soundbucket.core.database.dao.HomeRowDao
import com.woodarddigital.soundbucket.core.database.dao.LibraryDao
import com.woodarddigital.soundbucket.core.database.dao.LikesDao
import com.woodarddigital.soundbucket.core.database.dao.OutboxDao
import com.woodarddigital.soundbucket.core.database.dao.PlaylistDao
import com.woodarddigital.soundbucket.core.database.dao.PodcastDao
import com.woodarddigital.soundbucket.core.database.dao.ProgressDao
import com.woodarddigital.soundbucket.core.database.dao.SermonDao
import com.woodarddigital.soundbucket.core.database.dao.SyncStateDao
import com.woodarddigital.soundbucket.core.database.dao.TrackDao
import com.woodarddigital.soundbucket.core.database.entity.AlbumEntity
import com.woodarddigital.soundbucket.core.database.entity.AlbumGenreEntity
import com.woodarddigital.soundbucket.core.database.entity.ArtistAlbumEntity
import com.woodarddigital.soundbucket.core.database.entity.ArtistEntity
import com.woodarddigital.soundbucket.core.database.entity.BookChapterEntity
import com.woodarddigital.soundbucket.core.database.entity.BookEntity
import com.woodarddigital.soundbucket.core.database.entity.BookFileEntity
import com.woodarddigital.soundbucket.core.database.entity.BookmarkEntity
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleEntity
import com.woodarddigital.soundbucket.core.database.entity.CacheMetaEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadMemberEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadTombstoneEntity
import com.woodarddigital.soundbucket.core.database.entity.EpisodeEntity
import com.woodarddigital.soundbucket.core.database.entity.GenreEntity
import com.woodarddigital.soundbucket.core.database.entity.HomeRowEntity
import com.woodarddigital.soundbucket.core.database.entity.LibraryEntity
import com.woodarddigital.soundbucket.core.database.entity.LikedTrackEntity
import com.woodarddigital.soundbucket.core.database.entity.OutboxEntity
import com.woodarddigital.soundbucket.core.database.entity.PlaylistAliasEntity
import com.woodarddigital.soundbucket.core.database.entity.PlaylistEntity
import com.woodarddigital.soundbucket.core.database.entity.PlaylistTrackEntity
import com.woodarddigital.soundbucket.core.database.entity.PodcastEntity
import com.woodarddigital.soundbucket.core.database.entity.ProgressEntity
import com.woodarddigital.soundbucket.core.database.entity.SermonEntity
import com.woodarddigital.soundbucket.core.database.entity.SermonListMemberEntity
import com.woodarddigital.soundbucket.core.database.entity.SyncStateEntity
import com.woodarddigital.soundbucket.core.database.entity.TrackEntity
import com.woodarddigital.soundbucket.core.database.entity.TrackGenreEntity

/**
 * The offline cache and the outbox. Every schema change bumps [version], adds a `Migration` in `DatabaseModule` and a
 * migration test; there is deliberately no destructive fallback (a missing migration fails at open).
 */
@Database(
    entities = [
        LibraryEntity::class,
        BookEntity::class,
        BookFileEntity::class,
        BookChapterEntity::class,
        BookmarkEntity::class,
        AlbumEntity::class,
        ArtistEntity::class,
        ArtistAlbumEntity::class,
        TrackEntity::class,
        GenreEntity::class,
        TrackGenreEntity::class,
        AlbumGenreEntity::class,
        PlaylistEntity::class,
        PlaylistTrackEntity::class,
        LikedTrackEntity::class,
        PodcastEntity::class,
        EpisodeEntity::class,
        ProgressEntity::class,
        HomeRowEntity::class,
        CacheMetaEntity::class,
        SyncStateEntity::class,
        OutboxEntity::class,
        DownloadEntity::class,
        DownloadFileEntity::class,
        DownloadMemberEntity::class,
        DownloadTombstoneEntity::class,
        AutoRuleEntity::class,
        PlaylistAliasEntity::class,
        SermonEntity::class,
        SermonListMemberEntity::class,
    ],
    version = 7,
    exportSchema = true,
)
abstract class SoundBucketDatabase : RoomDatabase() {
    abstract fun libraryDao(): LibraryDao
    abstract fun bookDao(): BookDao
    abstract fun bookmarkDao(): BookmarkDao
    abstract fun albumDao(): AlbumDao
    abstract fun artistDao(): ArtistDao
    abstract fun trackDao(): TrackDao
    abstract fun genreDao(): GenreDao
    abstract fun playlistDao(): PlaylistDao
    abstract fun likesDao(): LikesDao
    abstract fun podcastDao(): PodcastDao
    abstract fun progressDao(): ProgressDao
    abstract fun homeRowDao(): HomeRowDao
    abstract fun cacheMetaDao(): CacheMetaDao
    abstract fun syncStateDao(): SyncStateDao
    abstract fun outboxDao(): OutboxDao
    abstract fun downloadDao(): DownloadDao
    abstract fun sermonDao(): SermonDao

    companion object {
        const val NAME = "soundbucket.db"
    }
}
