package com.woodarddigital.soundbucket.core.database

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.woodarddigital.soundbucket.core.database.entity.AlbumEntity
import com.woodarddigital.soundbucket.core.database.entity.BookEntity
import com.woodarddigital.soundbucket.core.database.entity.EpisodeEntity
import com.woodarddigital.soundbucket.core.database.entity.PlaylistEntity
import com.woodarddigital.soundbucket.core.database.entity.PodcastEntity
import com.woodarddigital.soundbucket.core.database.entity.ProgressEntity
import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import com.woodarddigital.soundbucket.core.database.entity.TrackEntity
import org.junit.After
import org.junit.Before
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
abstract class DbTestBase {
    protected lateinit var db: SoundBucketDatabase

    @Before
    fun openDb() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        // Queries run on Room's own executors; tests only block on the suspend/Flow results.
        db = Room.inMemoryDatabaseBuilder(context, SoundBucketDatabase::class.java).build()
    }

    @After
    fun closeDb() {
        db.close()
    }
}

fun book(
    id: String,
    title: String = id,
    libraryId: String = "lib-b",
    authors: List<String> = listOf("Author $id"),
    addedAt: Long = 0,
) = BookEntity(
    id = id,
    libraryId = libraryId,
    title = title,
    subtitle = null,
    authorsJson = EntityJson.refs(authors.map { RefJson("a-$it", it) }),
    narratorsJson = "[]",
    seriesJson = "[]",
    authorsText = authors.joinToString(", "),
    durationMs = 3_600_000,
    coverHash = null,
    addedAt = addedAt,
)

fun progress(
    id: String,
    positionMs: Long = 0,
    finished: Boolean = false,
    at: Long = 1,
    type: String = ProgressTargetType.BOOK,
) = ProgressEntity(type, id, positionMs, 3_600_000, finished, if (finished) at else null, at)

fun album(
    id: String,
    title: String = id,
    artist: String = "Artist",
    year: Int? = 2000,
    addedAt: Long = 0,
    libraryId: String = "lib-m",
) = AlbumEntity(
    id = id, libraryId = libraryId, title = title, albumArtistId = "ar-$artist", albumArtistName = artist,
    year = year, type = "album", trackCount = 10, durationMs = 1000, coverHash = null, addedAt = addedAt,
)

fun track(
    id: String,
    title: String = id,
    albumId: String = "al-1",
    albumTitle: String = "Album",
    disc: Int = 1,
    number: Int? = 1,
    artist: String = "Artist",
    libraryId: String = "lib-m",
) = TrackEntity(
    id = id, albumId = albumId, albumTitle = albumTitle, libraryId = libraryId, disc = disc, number = number,
    title = title, artistsJson = EntityJson.refs(listOf(RefJson("ar-$artist", artist))), artistsText = artist,
    albumArtistId = "ar-$artist", albumArtistName = artist, durationMs = 1000, size = 100, mime = "audio/mpeg",
    coverHash = null, canDownload = true,
)

fun playlist(id: String, name: String = id, kind: String = "manual") =
    PlaylistEntity(id = id, name = name, trackCount = 0, durationMs = 0, updatedAt = 1, kind = kind)

fun podcast(id: String, title: String = id, followed: Boolean = true, latest: Long? = null) = PodcastEntity(
    id = id, libraryId = "lib-p", title = title, author = "Host $id", coverHash = null, storageMode = "stream",
    episodeCount = 0, unplayedCount = 0, latestEpisodeAt = latest, followed = followed, feedStatus = "ok",
    lastPolledAt = null, addedAt = 1,
)

fun episode(id: String, podcastId: String, pubDate: Long, title: String = id) = EpisodeEntity(
    id = id, podcastId = podcastId, podcastTitle = "Show $podcastId", libraryId = "lib-p", title = title,
    pubDate = pubDate, durationMs = 1000, mediaKind = "audio", season = null, number = null, type = "full",
    explicit = false, preserved = false, pinned = false, canDownload = true, coverHash = null,
)
