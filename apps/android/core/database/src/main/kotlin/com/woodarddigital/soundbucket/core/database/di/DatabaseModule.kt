package com.woodarddigital.soundbucket.core.database.di

import android.content.Context
import androidx.room.Room
import androidx.room.migration.Migration
import com.woodarddigital.soundbucket.core.database.MIGRATION_1_2
import com.woodarddigital.soundbucket.core.database.MIGRATION_2_3
import com.woodarddigital.soundbucket.core.database.MIGRATION_3_4
import com.woodarddigital.soundbucket.core.database.MIGRATION_4_5
import com.woodarddigital.soundbucket.core.database.MIGRATION_5_6
import com.woodarddigital.soundbucket.core.database.MIGRATION_6_7
import com.woodarddigital.soundbucket.core.database.MIGRATION_7_8
import com.woodarddigital.soundbucket.core.database.SoundBucketDatabase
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
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
object DatabaseModule {
    /** Add each new `Migration` here (v1 is the first schema). No destructive fallback is configured on purpose. */
    internal val MIGRATIONS: Array<Migration> = arrayOf(MIGRATION_1_2, MIGRATION_2_3, MIGRATION_3_4, MIGRATION_4_5, MIGRATION_5_6, MIGRATION_6_7, MIGRATION_7_8)

    @Provides
    @Singleton
    fun provideDatabase(@ApplicationContext context: Context): SoundBucketDatabase =
        Room.databaseBuilder(context, SoundBucketDatabase::class.java, SoundBucketDatabase.NAME)
            .addMigrations(*MIGRATIONS)
            .build()

    @Provides fun libraryDao(db: SoundBucketDatabase): LibraryDao = db.libraryDao()
    @Provides fun bookDao(db: SoundBucketDatabase): BookDao = db.bookDao()
    @Provides fun bookmarkDao(db: SoundBucketDatabase): BookmarkDao = db.bookmarkDao()
    @Provides fun albumDao(db: SoundBucketDatabase): AlbumDao = db.albumDao()
    @Provides fun artistDao(db: SoundBucketDatabase): ArtistDao = db.artistDao()
    @Provides fun trackDao(db: SoundBucketDatabase): TrackDao = db.trackDao()
    @Provides fun genreDao(db: SoundBucketDatabase): GenreDao = db.genreDao()
    @Provides fun playlistDao(db: SoundBucketDatabase): PlaylistDao = db.playlistDao()
    @Provides fun likesDao(db: SoundBucketDatabase): LikesDao = db.likesDao()
    @Provides fun podcastDao(db: SoundBucketDatabase): PodcastDao = db.podcastDao()
    @Provides fun progressDao(db: SoundBucketDatabase): ProgressDao = db.progressDao()
    @Provides fun homeRowDao(db: SoundBucketDatabase): HomeRowDao = db.homeRowDao()
    @Provides fun cacheMetaDao(db: SoundBucketDatabase): CacheMetaDao = db.cacheMetaDao()
    @Provides fun syncStateDao(db: SoundBucketDatabase): SyncStateDao = db.syncStateDao()
    @Provides fun outboxDao(db: SoundBucketDatabase): OutboxDao = db.outboxDao()
    @Provides fun downloadDao(db: SoundBucketDatabase): DownloadDao = db.downloadDao()
    @Provides fun sermonDao(db: SoundBucketDatabase): SermonDao = db.sermonDao()
}
