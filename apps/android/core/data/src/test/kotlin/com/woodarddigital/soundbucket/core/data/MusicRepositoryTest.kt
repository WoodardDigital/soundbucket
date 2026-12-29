package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.AlbumSort
import com.woodarddigital.soundbucket.core.database.dao.LikedSort
import com.woodarddigital.soundbucket.core.database.dao.TrackSort
import com.woodarddigital.soundbucket.core.model.MusicHomeRow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MusicRepositoryTest : SyncTestBase() {
    private val gate by lazy { cache() }

    private fun repo() = RoomMusicRepository(
        musicApi, progressApi, db.albumDao(), db.artistDao(), db.trackDao(), db.genreDao(), db.playlistDao(),
        db.likesDao(), db.homeRowDao(), db.syncStateDao(), gate, time, db.downloadDao(), PendingWrites(db.outboxDao()), lock,
    )

    private fun album(id: String, title: String = id, year: Int = 2000, added: Long = 10) =
        """{"id":"$id","libraryId":"lib-m","title":"$title","albumArtist":{"id":"ar1","name":"Art"},"year":$year,"trackCount":2,"durationMs":1000,"addedAt":$added}"""

    private fun track(id: String, album: String = "al1", title: String = id, number: Int = 1) =
        """{"id":"$id","albumId":"$album","albumTitle":"Alb","libraryId":"lib-m","title":"$title","number":$number,""" +
            """"artists":[{"id":"ar1","name":"Art"}],"albumArtist":{"id":"ar1","name":"Art"},"durationMs":1000,"size":10,""" +
            """"mime":"audio/mpeg","canDownload":true,"genres":[{"id":"g1","name":"Rock"}]}"""

    // --- one song ---

    @Test
    fun oneSongIsAskedForAndSavedWithTheListRows() = runBlocking {
        routes["/api/tracks/t9"] = { json(track("t9", "al9")) }
        val r = repo()
        assertNull(r.track("t9"))
        assertEquals(RefreshResult.Ok(true), r.refreshTrack("t9"))
        assertEquals("al9", r.track("t9")?.albumId)
        assertEquals("/api/tracks/t9", requests.single().requestUrl!!.encodedPath)
    }

    @Test
    fun anOlderServerAnswers404AndTheSongStaysUnknown() = runBlocking {
        routes["/api/tracks/t9"] = { error(404, "not_found") }
        val r = repo()
        val res = r.refreshTrack("t9")
        assertTrue(res is RefreshResult.Error && res.status == 404)
        assertNull(r.track("t9"))
    }

    // --- tag play ---

    @Test
    fun aTagPlaylistSavesItsSongsAndMakesNoPlaylistRow() = runBlocking {
        routes["/api/playlists/p9/tag-play"] = { json("""{"id":"p9","name":"Road trip","tracks":[${track("t1")},${track("t2")}]}""") }
        val r = repo()
        val res = r.tagPlaylist("p9") as TagPlaylist.Found
        assertEquals("Road trip", res.name)
        assertEquals(listOf("t1", "t2"), res.tracks.map { it.id })
        assertNotNull(r.track("t1"))
        assertNull(db.playlistDao().getById("p9"))
    }

    @Test
    fun aTagPlaylistThatIsOffOrOnAnOlderServerIsNotFound() = runBlocking {
        routes["/api/playlists/p9/tag-play"] = { error(404, "not_found") }
        assertEquals(TagPlaylist.NotFound, repo().tagPlaylist("p9"))
    }

    @Test
    fun theOwnersSwitchCallsPutAndDeleteAndReportsFailure() = runBlocking {
        routes["/api/playlists/p9/tag-play"] = { okhttp3.mockwebserver.MockResponse().setResponseCode(204) }
        val r = repo()
        assertTrue(r.setTagPlay("p9", true))
        assertTrue(r.setTagPlay("p9", false))
        assertEquals(listOf("PUT", "DELETE"), requests.map { it.method })
        routes["/api/playlists/p9/tag-play"] = { error(404, "not_found") }
        assertEquals(false, r.setTagPlay("p9", true))
    }

    // --- downloads (A3) ---

    @Test
    fun downloadedTracksAndAlbumsAreTheCachedOnesWithAFinishedFile() = runBlocking {
        routes["/api/albums"] = { json("""{"albums":[${album("al1")},${album("al2")}],"total":2}""") }
        routes["/api/tracks"] = { json("""{"tracks":[${track("t1", "al1")},${track("t2", "al2")}],"total":2}""") }
        val r = repo()
        r.refreshAlbums(AlbumListQuery())
        r.refreshTracks(TrackListQuery())
        assertTrue(r.observeDownloadedTracks().first().isEmpty())
        val dao = db.downloadDao()
        dao.upsert(com.woodarddigital.soundbucket.core.database.entity.DownloadEntity("album:al1", "album", "al1", "A", addedAt = 1))
        val f = com.woodarddigital.soundbucket.core.database.entity.DownloadFileEntity(
            "track:t1", "track", "t1", path = "/x", urlPath = "/y", state = com.woodarddigital.soundbucket.core.database.entity.DownloadFileState.DONE,
        )
        dao.insertFiles(listOf(f))
        dao.insertMembers(listOf(com.woodarddigital.soundbucket.core.database.entity.DownloadMemberEntity("album:al1", "track:t1", 0)))
        assertEquals(listOf("t1"), r.observeDownloadedTracks().first().map { it.id })
        assertEquals(listOf("al1"), r.observeDownloadedAlbums().first().map { it.id })
    }

    // --- albums ---

    @Test
    fun albumsListIsCachedPagedAndSortedOnTheServer() = runBlocking {
        routes["/api/albums"] = { req ->
            val offset = req.requestUrl!!.queryParameter("offset")!!.toInt()
            val ids = (offset until minOf(offset + 50, 70)).map { album("al$it") }
            json("""{"albums":[${ids.joinToString(",")}],"total":70}""")
        }
        val r = repo()
        val q = AlbumListQuery(libraryId = "lib-m", sort = AlbumSort.YEAR)
        r.refreshAlbums(q)
        val u = requests.single().requestUrl!!
        assertEquals("year", u.queryParameter("sort"))
        assertEquals("desc", u.queryParameter("order"))
        assertEquals("lib-m", u.queryParameter("library"))
        assertEquals("50", u.queryParameter("limit"))
        assertEquals(RefreshResult.Ok(false), r.refreshAlbums(q))
        r.loadMoreAlbums(q)
        assertEquals("50", requests.last().requestUrl!!.queryParameter("offset"))
        assertEquals(70, r.observeAlbums(q).first().size)
        assertEquals(PageInfo(70, 70), r.observeAlbumsPaging(q).first())
    }

    @Test
    fun albumDetailStoresTracksAndGenres() = runBlocking {
        routes["/api/albums/al1"] = {
            json(
                """{"id":"al1","libraryId":"lib-m","title":"Alb","albumArtist":{"id":"ar1","name":"Art"},"discCount":2,"sizeBytes":99,
                    "canDownload":true,"genres":[{"id":"g1","name":"Rock"}],
                    "tracks":[${track("t2", number = 2)},${track("t1", number = 1)}]}""",
            )
        }
        val r = repo()
        assertNull(r.observeAlbum("al1").first())
        r.refreshAlbum("al1")
        val d = r.observeAlbum("al1").first()!!
        assertEquals(listOf("t1", "t2"), d.tracks.map { it.id })
        assertEquals(2, d.discCount)
        assertEquals("Rock", d.genres.single().name)
        assertEquals("Rock", d.tracks[0].genres.single().name)
        assertEquals(RefreshResult.Ok(false), r.refreshAlbum("al1"))
    }

    // --- playlists ---

    @Test
    fun playlistsListPutsLikedFirstAndDropsRemovedOnes() = runBlocking {
        routes["/api/playlists"] = {
            json("""{"playlists":[{"id":"p1","name":"Zed","trackCount":1},{"id":"liked","name":"Liked Songs","kind":"liked","trackCount":5},{"id":"p2","name":"Alpha","kind":"smart"}]}""")
        }
        val r = repo()
        r.refreshPlaylists()
        assertEquals("1", requests.single().requestUrl!!.queryParameter("system"))
        assertEquals(listOf("liked", "p2", "p1"), r.observePlaylists().first().map { it.id })
        routes["/api/playlists"] = { json("""{"playlists":[{"id":"p1","name":"Zed"}]}""") }
        r.refreshPlaylists(force = true)
        assertEquals(listOf("p1"), r.observePlaylists().first().map { it.id })
    }

    @Test
    fun playlistDetailKeepsOrderAndUnavailableInfo() = runBlocking {
        routes["/api/playlists/p1"] = {
            json(
                """{"id":"p1","name":"Mix","trackCount":2,"createdAt":5,"unavailableCount":1,"unavailableIds":["gone"],
                    "rules":{"match":"all"},"tracks":[${track("t2")},${track("t1")}]}""",
            )
        }
        val r = repo()
        r.refreshPlaylist("p1")
        val d = r.observePlaylist("p1").first()!!
        assertEquals(listOf("t2", "t1"), d.tracks.map { it.id })
        assertEquals(1, d.unavailableCount)
        assertEquals(listOf("gone"), d.unavailableIds)
        assertNotNull(d.rules)
    }

    // --- artists / genres / songs ---

    @Test
    fun artistsListAndDetail() = runBlocking {
        routes["/api/artists"] = { json("""{"artists":[{"id":"ar2","libraryId":"lib-m","name":"Zed"},{"id":"ar1","libraryId":"lib-m","name":"Art","albumCount":1}],"total":2}""") }
        routes["/api/artists/ar1"] = {
            json("""{"artist":{"id":"ar1","libraryId":"lib-m","name":"Art","albumCount":1,"trackCount":2},"albums":[${album("al1")}],"appearsOn":[${album("al9")}]}""")
        }
        val r = repo()
        r.refreshArtists()
        assertEquals(listOf("Art", "Zed"), r.observeArtists().first().map { it.name })
        r.refreshArtist("ar1")
        val d = r.observeArtist("ar1")
            .first()!!
        assertEquals(listOf("al1"), d.albums.map { it.id })
        assertEquals(listOf("al9"), d.appearsOn.map { it.id })
    }

    @Test
    fun artistCoversAreCachedFromTheListAndTheDetailAndClearedWhenTheServerDropsThem() = runBlocking {
        routes["/api/artists"] = {
            json("""{"artists":[{"id":"ar1","libraryId":"lib-m","name":"Art","coverAlbumId":"al1","coverHash":"h1"},{"id":"ar2","libraryId":"lib-m","name":"Zed"}],"total":2}""")
        }
        routes["/api/artists/ar2"] = {
            json("""{"artist":{"id":"ar2","libraryId":"lib-m","name":"Zed","coverAlbumId":"al7","coverHash":"h7"},"albums":[],"appearsOn":[]}""")
        }
        val r = repo()
        r.refreshArtists()
        val list = r.observeArtists().first()
        assertEquals("al1" to "h1", list[0].coverAlbumId to list[0].coverHash)
        assertEquals(null, list[1].coverAlbumId) // an old server: no fields
        r.refreshArtist("ar2")
        val zed = r.observeArtist("ar2").first()!!.artist
        assertEquals("al7" to "h7", zed.coverAlbumId to zed.coverHash)
        // The next list refresh replaces the row, so a cover the server stopped sending goes away.
        routes["/api/artists"] = { json("""{"artists":[{"id":"ar1","libraryId":"lib-m","name":"Art","coverAlbumId":null,"coverHash":null}],"total":1}""") }
        r.refreshArtists(force = true)
        assertEquals(null, r.observeArtists().first().first { it.id == "ar1" }.coverAlbumId)
    }

    @Test
    fun genresListUsesALongerTtl() = runBlocking {
        routes["/api/music/genres"] = { json("""{"genres":[{"id":"g1","libraryId":"lib-m","name":"Rock","albumCount":1,"trackCount":9}]}""") }
        val r = repo()
        r.refreshGenres()
        time.advance(Ttl.LIST_MS + 1) // past a list TTL, inside the 30 minute genres TTL
        assertEquals(RefreshResult.Ok(false), r.refreshGenres())
        time.advance(Ttl.GENRES_MS)
        assertEquals(RefreshResult.Ok(true), r.refreshGenres())
        assertEquals("Rock", r.observeGenres().first().single().name)
    }

    @Test
    fun genreDetailPagesTracksInServerOrder() = runBlocking {
        routes["/api/music/genres/g1"] = { req ->
            val offset = req.requestUrl!!.queryParameter("offset")!!.toInt()
            val tracks = if (offset == 0) listOf(track("t3"), track("t1")) else listOf(track("t2"))
            json("""{"genre":{"id":"g1","libraryId":"lib-m","name":"Rock","albumCount":1,"trackCount":3},"albums":[${album("al1")}],"tracks":[${tracks.joinToString(",")}],"total":3}""")
        }
        val r = repo()
        r.refreshGenre("g1")
        val first = r.observeGenre("g1").first()!!
        assertEquals(listOf("t3", "t1"), first.tracks.map { it.id })
        assertEquals(3, first.total)
        r.loadMoreGenreTracks("g1")
        val all = r.observeGenre("g1").first()!!
        assertEquals(listOf("t3", "t1", "t2"), all.tracks.map { it.id })
        assertEquals(listOf("al1"), all.albums.map { it.id }) // album links survive page two
    }

    @Test
    fun tracksListSortsOnTheServerAndLocally() = runBlocking {
        routes["/api/tracks"] = { json("""{"tracks":[${track("b", title = "Bee")},${track("a", title = "Ant")}],"total":2}""") }
        val r = repo()
        val q = TrackListQuery(sort = TrackSort.TITLE)
        r.refreshTracks(q)
        val u = requests.single().requestUrl!!
        assertEquals("title", u.queryParameter("sort"))
        assertEquals("asc", u.queryParameter("order"))
        assertEquals(listOf("a", "b"), r.observeTracks(q).first().map { it.id })
    }

    // --- liked ---

    @Test
    fun likedListRefreshesIdsAndTracks() = runBlocking {
        routes["/api/likes/ids"] = { json("""{"ids":["t2","t1","t9"],"updatedAt":7}""") }
        routes["/api/likes"] = {
            json("""{"tracks":[${track("t2")},${track("t1")}],"total":3,"unavailableCount":1,"updatedAt":7,"durationMs":5000}""")
        }
        val r = repo()
        val q = LikedQuery()
        r.refreshLiked(q)
        val l = r.observeLiked(q).first()
        assertEquals(listOf("t2", "t1"), l.tracks.map { it.id })
        assertEquals(3, l.total)
        assertEquals(1, l.unavailableCount)
        assertEquals(5000L, l.durationMs)
        assertEquals(setOf("t1", "t2", "t9"), r.observeLikedIds().first())
        assertEquals("liked", requestsTo("/api/likes").single().requestUrl!!.queryParameter("sort"))
        assertEquals("desc", requestsTo("/api/likes").single().requestUrl!!.queryParameter("order"))
        r.loadMoreLiked(q)
        assertEquals("2", requestsTo("/api/likes").last().requestUrl!!.queryParameter("offset"))
        assertEquals(1, requestsTo("/api/likes/ids").size) // ids come with page one only
    }

    @Test
    fun likedTitleSortIsSentAndAppliedLocally() = runBlocking {
        routes["/api/likes/ids"] = { json("""{"ids":["t1","t2"]}""") }
        routes["/api/likes"] = { json("""{"tracks":[${track("t1", title = "Zed")},${track("t2", title = "Abe")}],"total":2}""") }
        val r = repo()
        val q = LikedQuery(sort = LikedSort.TITLE)
        r.refreshLiked(q)
        assertEquals("asc", requestsTo("/api/likes").single().requestUrl!!.queryParameter("order"))
        assertEquals(listOf("t2", "t1"), r.observeLiked(q).first().tracks.map { it.id })
    }

    // --- home rows ---

    @Test
    fun musicHomeRowsSurviveTheJsonRoundTripAndFeedTheCaches() = runBlocking {
        routes["/api/music/home"] = {
            json(
                """{"rows":[{"id":"jump_back","title":"Jump back in","items":[${album("al1")}]},
                    {"id":"top_month","title":"Most played","items":[${track("t1")}],"playAll":true},
                    {"id":"mystery","title":"?","items":[]},
                    {"id":"recent","title":"Recently played","items":[{"kind":"liked","id":"liked","title":"Liked Songs","lastPlayedAt":5}]}]}""",
            )
        }
        val r = repo()
        assertNull(r.observeHome().first())
        r.refreshHome()
        val rows = r.observeHome().first()!!
        assertEquals(listOf("jump_back", "top_month", "recent"), rows.map { it.id })
        assertEquals("al1", (rows[0] as MusicHomeRow.JumpBack).items.single().id)
        assertEquals("liked", (rows[2] as MusicHomeRow.Recent).items.single().kind)
        assertNotNull(db.albumDao().getById("al1"))
        assertNotNull(db.trackDao().getById("t1"))
        assertEquals(RefreshResult.Ok(false), r.refreshHome())
        time.advance(Ttl.MUSIC_HOME_MS)
        assertEquals(RefreshResult.Ok(true), r.refreshHome())
    }

    @Test
    fun failureKeepsEverythingAndOfflineIsReported() = runBlocking {
        routes["/api/music/genres"] = { json("""{"genres":[{"id":"g1","libraryId":"lib-m","name":"Rock"}]}""") }
        val r = repo()
        r.refreshGenres()
        routes["/api/music/genres"] = { error(500, "internal_error") }
        assertTrue(r.refreshGenres(force = true) is RefreshResult.Error)
        server.shutdown()
        assertEquals(RefreshResult.Offline, r.refreshGenres(force = true))
        assertEquals(1, r.observeGenres().first().size)
    }
}
