package com.woodarddigital.soundbucket.music

import com.woodarddigital.soundbucket.core.data.LikedList
import com.woodarddigital.soundbucket.core.model.AlbumDetail
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ArtistDetail
import com.woodarddigital.soundbucket.core.model.ArtistRef
import com.woodarddigital.soundbucket.core.model.ArtistSummary
import com.woodarddigital.soundbucket.core.model.ContextTile
import com.woodarddigital.soundbucket.core.model.GenreDetail
import com.woodarddigital.soundbucket.core.model.GenreRef
import com.woodarddigital.soundbucket.core.model.GenreSummary
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.MusicHomeRow
import com.woodarddigital.soundbucket.core.model.PlaylistDetail
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.TrackSummary

/** Fake wire data for the music tests and screenshots. */
object MusicFixtures {
    val nina = ArtistRef("ar1", "Nina Vale")
    val oslo = ArtistRef("ar2", "The Oslo Tapes")
    val kite = ArtistRef("ar3", "Kite & Compass")

    fun album(i: Int, title: String = "Album $i", artist: ArtistRef = nina, year: Int? = 2000 + i, tracks: Int = 10, ms: Long = 2_400_000) =
        AlbumSummary(id = "al$i", libraryId = "m1", title = title, albumArtist = artist, year = year, trackCount = tracks, durationMs = ms, coverHash = "h$i", addedAt = i.toLong())

    val albums = listOf(
        album(1, "Night Bus to Nowhere", nina, 2021),
        album(2, "Harbour Lights", oslo, 2019),
        album(3, "Paper Kites", kite, 2016),
        album(4, "Slow Cartography", nina, 2023),
        album(5, "Static & Bloom", oslo, 2012),
        album(6, "The Long Way Round", kite, 2008),
    )

    fun track(i: Int, album: AlbumSummary = albums[0], title: String = "Track $i", disc: Int = 1, number: Int? = i, ms: Long = 187_000 + i * 11_000L) =
        TrackSummary(
            id = "t$i", albumId = album.id, albumTitle = album.title, libraryId = "m1", disc = disc, number = number, title = title,
            artists = listOf(album.albumArtist), albumArtist = album.albumArtist, durationMs = ms, coverHash = album.coverHash,
        )

    val songs = listOf(
        track(1, albums[0], "Night Bus to Nowhere"),
        track(2, albums[0], "Streetlight Hymn"),
        track(3, albums[1], "Harbour Lights"),
        track(4, albums[2], "Paper Kites"),
        track(5, albums[3], "Slow Cartography"),
        track(6, albums[4], "Static & Bloom"),
    )

    val artists = listOf(
        ArtistSummary("ar1", "m1", "Nina Vale", albumCount = 2, trackCount = 21),
        ArtistSummary("ar2", "m1", "The Oslo Tapes", albumCount = 2, trackCount = 19),
        ArtistSummary("ar3", "m1", "Kite & Compass", albumCount = 1, trackCount = 1),
    )

    val genres = listOf(
        GenreSummary("g1", "m1", "Indie Folk", albumCount = 4, trackCount = 41),
        GenreSummary("g2", "m1", "Ambient", albumCount = 1, trackCount = 9),
        GenreSummary("g3", "m1", "Synth-pop", albumCount = 2, trackCount = 22),
        GenreSummary("g4", "m1", "Post-rock", albumCount = 1, trackCount = 7),
    )

    val playlists = listOf(
        PlaylistSummary("liked", "Liked Songs", trackCount = 42, kind = "liked"),
        PlaylistSummary("p1", "Late night drive", trackCount = 18, durationMs = 4_380_000, kind = "manual", coverAlbumId = "al1", coverHash = "h1"),
        PlaylistSummary("p2", "Forgotten favourites", trackCount = 100, durationMs = 22_000_000, kind = "smart"),
        PlaylistSummary("p3", "Sunday morning", trackCount = 1, durationMs = 190_000, kind = "manual"),
    )

    val homeRows: List<MusicHomeRow> = listOf(
        MusicHomeRow.Recent(
            items = listOf(
                ContextTile("album", "al1", "Night Bus to Nowhere", "h1"),
                ContextTile("liked", "liked", "Liked Songs"),
                ContextTile("playlist", "p1", "Late night drive", "h1", "al1"),
                ContextTile("smart", "p2", "Forgotten favourites"),
            ),
        ),
        MusicHomeRow.JumpBack(items = albums.take(4)),
        MusicHomeRow.TopMonth(items = songs.take(4)),
        MusicHomeRow.Rediscover(items = songs.drop(2)),
        MusicHomeRow.Added(items = albums.drop(2)),
    )

    val musicLibraries = listOf(
        MeLibrary("m1", "Main music", "music", "listener"),
        MeLibrary("m2", "Vinyl rips", "music", "listener"),
    )

    val albumDetail = AlbumDetail(
        id = "al1", libraryId = "m1", title = "Night Bus to Nowhere", albumArtist = nina, year = 2021, trackCount = 5,
        durationMs = 1_100_000, coverHash = "h1", discCount = 1, genres = listOf(GenreRef("g1", "Indie Folk"), GenreRef("g2", "Ambient")),
        tracks = (1..5).map { track(it, albums[0], title = listOf("Night Bus to Nowhere", "Streetlight Hymn", "Terminus", "Rain on the 14", "Last Stop (Reprise)")[it - 1]) },
    )

    val multiDiscAlbum = albumDetail.copy(
        id = "al7", title = "Complete Sessions", year = 2017, type = "compilation", trackCount = 6, discCount = 2, durationMs = 4_980_000, genres = emptyList(),
        tracks = (1..3).map { track(it, albums[1], "Morning Take $it", disc = 1, number = it) } +
            (1..3).map { track(10 + it, albums[1], "Evening Take $it", disc = 2, number = it) },
    )

    val artistDetail = ArtistDetail(
        artist = artists[0],
        albums = listOf(albums[0], albums[3]),
        appearsOn = listOf(albums[2], albums[5]),
    )

    val genreDetail = GenreDetail(
        genre = genres[0],
        albums = albums.take(4),
        tracks = songs,
        total = 41,
    )

    val likedList = LikedList(songs, total = 42, unavailableCount = 2, durationMs = 9_300_000)

    val manualPlaylist = PlaylistDetail(
        id = "p1", name = "Late night drive", trackCount = 6, durationMs = 1_300_000, kind = "manual", coverAlbumId = "al1", coverHash = "h1",
        tracks = songs,
    )

    val smartPlaylist = manualPlaylist.copy(id = "p2", name = "Forgotten favourites", kind = "smart", coverAlbumId = null, coverHash = null)
}
