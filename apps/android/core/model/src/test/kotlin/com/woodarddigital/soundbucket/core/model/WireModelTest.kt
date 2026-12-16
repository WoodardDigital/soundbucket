package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Decodes realistic server responses (fixtures/) with the same Json settings the app uses. */
class WireModelTest {
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true; explicitNulls = false }

    private fun fixture(name: String): String =
        checkNotNull(javaClass.getResource("/fixtures/$name")) { "missing fixture $name" }.readText()

    private inline fun <reified T> load(name: String): T = json.decodeFromString<T>(fixture(name))

    @Test
    fun homeMixesKindsAndSkipsUnknown() {
        val home = load<HomeResponse>("home.json")
        assertEquals(2, home.continueListening.size)
        assertTrue(home.continueListening[0] is ItemSummary)
        val episode = home.continueListening[1] as EpisodeSummary
        assertEquals("Hardcore History", episode.podcastTitle)
        assertEquals(600_000L, episode.progress?.positionMs)
        assertEquals(2, home.recentlyAdded.size)
        assertTrue(home.recentlyAdded[0] is ItemSummary)
        assertEquals(1959, (home.recentlyAdded[1] as AlbumSummary).year)
        assertEquals(listOf("book", "album", "playlist", "liked"), home.shortcuts.map { it.kind })
        assertEquals("a1", home.shortcuts[2].coverAlbumId)
        assertNull(home.shortcuts[0].coverAlbumId)
        assertEquals(1, home.newEpisodes.size)
        assertNull(home.newEpisodes[0].durationMs)
    }

    @Test
    fun homeToleratesMissingSections() {
        val home = json.decodeFromString<HomeResponse>("{}")
        assertTrue(home.continueListening.isEmpty() && home.recentlyAdded.isEmpty() && home.shortcuts.isEmpty())
    }

    @Test
    fun itemListAndDetail() {
        val list = load<ItemsResponse>("items.json")
        assertEquals(2, list.total)
        assertEquals("1", list.items[1].series.single().sequence)
        assertTrue(list.items[1].progress!!.isFinished)

        val detail = load<ItemDetail>("item-detail.json")
        assertEquals(2, detail.files.size)
        assertNull(detail.files[1].mime)
        assertEquals(29_160_000L, detail.files[1].offsetMs)
        assertEquals("Chapter 2", detail.chapters[1].title)
        val bookmark = detail.bookmarks.single()
        assertNull(bookmark.deletedAt)
        assertNull(bookmark.serverUpdatedAt)
        assertEquals("b1", detail.toSummary().id)
    }

    @Test
    fun progressWithAndWithoutServerUpdatedAt() {
        val new = load<ProgressListResponse>("progress-new.json").progress
        assertEquals(1766000005000L, new[0].serverUpdatedAt)
        assertEquals("episode", new[1].targetType)
        assertEquals(1766000100000L, new[1].finishedAt)
        val old = load<ProgressListResponse>("progress-old.json").progress
        assertNull(old.single().serverUpdatedAt)
    }

    @Test
    fun bookmarkPullWithTombstonesAndWithout() {
        val pulled = load<BookmarksResponse>("bookmarks-pull.json").bookmarks
        assertNull(pulled[0].deletedAt)
        assertEquals(1766100000000L, pulled[1].deletedAt)
        assertEquals(1766100002000L, pulled[1].serverUpdatedAt)
        val old = load<BookmarksResponse>("bookmarks-old.json").bookmarks.single()
        assertNull(old.deletedAt)
        assertNull(old.serverUpdatedAt)
    }

    @Test
    fun syncResponseCarriesPerEntryErrors() {
        val r = load<SyncResponse>("sync-response.json")
        assertTrue(r.progress[0].applied)
        assertEquals(1766000201000L, r.progress[0].progress?.serverUpdatedAt)
        assertEquals("not_found", r.progress[1].error?.code)
        assertTrue(SyncErrors.isPermanent(r.progress[1].error?.code))
        assertFalse(r.progress[2].applied)
        assertEquals(999L, r.progress[2].progress?.positionMs)
        assertEquals("invalid_request", r.bookmarks[1].error?.code)
        assertTrue(r.plays[0].recorded)
        assertEquals(ErrorCodes.TIMESTAMP_TOO_OLD, r.plays[1].error?.code)
        assertFalse(SyncErrors.isPermanent("internal_error"))
        assertFalse(SyncErrors.isPermanent(null))
    }

    @Test
    fun syncRequestEncodesWhatTheServerExpects() {
        val request = SyncRequest(
            progress = listOf(
                SyncProgressEntry("b1", TargetType.BOOK, 10, 100, false, 1766000000000, "dev1"),
                SyncProgressEntry("e1", TargetType.EPISODE, 10, 100, true, 1766000000001, "dev1", listenedMs = 5, streamed = false),
            ),
            bookmarks = listOf(
                SyncBookmarkOp.Upsert("bm1", "b1", 900, "note", 1766000000002),
                SyncBookmarkOp.Delete("bm2", 1766000000003),
            ),
            plays = listOf(PlayEntry("c1", "t1", null, null, 1766000000004, 1000, "dev1")),
        )
        val out = json.parseToJsonElement(json.encodeToString(SyncRequest.serializer(), request)).jsonObject
        val progress = out["progress"] as kotlinx.serialization.json.JsonArray
        assertEquals("book", progress[0].jsonObject["targetType"]?.let { (it as JsonPrimitive).content })
        assertFalse(progress[0].jsonObject.containsKey("listenedMs"))
        assertEquals("false", (progress[1].jsonObject["streamed"] as JsonPrimitive).content)
        val bookmarks = out["bookmarks"] as kotlinx.serialization.json.JsonArray
        assertEquals("upsert", (bookmarks[0].jsonObject["op"] as JsonPrimitive).content)
        assertEquals("note", (bookmarks[0].jsonObject["note"] as JsonPrimitive).content)
        assertEquals("delete", (bookmarks[1].jsonObject["op"] as JsonPrimitive).content)
        assertFalse(bookmarks[1].jsonObject.containsKey("itemId"))
        val play = (out["plays"] as kotlinx.serialization.json.JsonArray)[0].jsonObject
        assertTrue("contextType must be an explicit null", play.containsKey("contextType"))
        assertTrue(play.containsKey("contextId"))
        assertFalse(play.containsKey("streamed"))
    }

    @Test
    fun albumArtistGenreDetail() {
        val album = load<AlbumDetail>("album-detail.json")
        assertEquals("Miles Davis", album.albumArtist.name)
        assertEquals(2, album.tracks.size)
        assertNull(album.tracks[1].number)
        assertTrue(album.tracks[1].genres.isEmpty())
        assertEquals("Jazz", album.tracks[0].genres.single().name)
        assertEquals("a1", album.toSummary().id)

        val artist = load<ArtistDetail>("artist-detail.json")
        assertEquals(5, artist.artist.trackCount)
        assertNull(artist.appearsOn.single().year)

        val genre = load<GenreDetail>("genre-detail.json")
        assertEquals(40, genre.total)
        assertEquals(1, genre.tracks.size)
    }

    @Test
    fun playlistsKeepRulesRaw() {
        val lists = load<PlaylistsResponse>("playlists.json").playlists
        assertEquals(listOf("liked", "manual", "smart", null), lists.map { it.kind })
        assertEquals(true, lists[1].containsTrack)
        assertEquals("a1", lists[1].coverAlbumId)
        val smart = load<PlaylistDetail>("playlist-detail-smart.json")
        val rules: JsonObject = smart.rules!!
        assertEquals("all", (rules["match"] as JsonPrimitive).content)
        assertEquals("deadbeef", smart.contentHash)
        assertEquals(1, smart.tracks.size)
    }

    @Test
    fun likes() {
        val ids = load<LikeIdsResponse>("like-ids.json")
        assertEquals(listOf("t9", "t3", "t1"), ids.ids)
        assertEquals(1766000000000L, ids.updatedAt)
        val likes = load<LikesResponse>("likes.json")
        assertEquals(2, likes.unavailableCount)
        assertNull(likes.updatedAt)
    }

    @Test
    fun musicHomeRowsAreTypedAndUnknownSkipped() {
        val rows = load<MusicHomeResponse>("music-home.json").rows
        assertEquals(listOf("recent", "jump_back", "top_month", "added", "rediscover"), rows.map { it.id })
        val recent = rows[0] as MusicHomeRow.Recent
        assertEquals(listOf("album", "playlist", "liked", "smart"), recent.items.map { it.kind })
        assertEquals("a1", recent.items[1].coverAlbumId)
        assertEquals(1, (rows[1] as MusicHomeRow.JumpBack).items.size)
        val top = rows[2] as MusicHomeRow.TopMonth
        assertEquals(2, top.items.size)
        assertTrue(top.playAll)
        assertEquals("Recently added", rows[3].title)
        assertEquals(1, (rows[4] as MusicHomeRow.Rediscover).items.size)
    }

    @Test
    fun podcastsWithCapabilities() {
        val r = load<PodcastsResponse>("podcasts.json")
        assertEquals(2, r.total)
        assertTrue(r.capabilities.enabled)
        assertEquals("no_allowance", r.capabilities.preserveReason)
        assertEquals(5000L, r.capabilities.storage?.maxBytes)
        assertEquals("pending", r.podcasts[1].feedStatus)
        assertNull(r.podcasts[1].latestEpisodeAt)
        val episodes = load<EpisodesResponse>("podcast-episodes.json")
        assertEquals("video", episodes.episodes[1].mediaKind)
        assertEquals(2, episodes.episodes[1].season)
    }

    @Test
    fun requestsConfig() {
        val c = load<RequestsConfig>("requests-config.json")
        assertTrue(c.enabled && c.canRequest)
        assertEquals("approval", c.mode)
        assertEquals(4, c.remainingToday)
        assertNull(c.canApprove)
        assertFalse(json.decodeFromString<RequestsConfig>("{}").enabled)
    }

    @Test
    fun meParsesNewAndOldShapes() {
        val me = load<MeResponse>("me-full.json")
        assertEquals("gdrive", me.libraries[1].storageType)
        assertEquals(true, me.libraries[1].isPrivate)
        assertEquals("bob", me.libraries[1].sharedBy)
        assertEquals("read_only", me.libraries[1].uploads?.reason)
        assertEquals(3, me.quota?.maxLibraries)
        assertNull(me.quota?.maxStorageBytes)
        assertEquals(8388608L, me.uploads?.chunkBytes)
        assertNotNull(me.drive)
        val old = load<MeResponse>("me-old.json")
        assertNull(old.quota)
        assertNull(old.drive)
        assertNull(old.libraries.single().storageType)
        assertNull(old.libraries.single().isPrivate)
    }

    @Test
    fun artistArtIsOptionalAndNullable() {
        val artists = load<ArtistsResponse>("artists-art.json").artists
        // New server: the newest album with art and its hash.
        assertEquals("a1", artists[0].coverAlbumId)
        assertEquals("cov1", artists[0].coverHash)
        // New server, no art: explicit nulls.
        assertNull(artists[1].coverAlbumId)
        assertNull(artists[1].coverHash)
        // Old server: the fields are absent.
        assertNull(artists[2].coverAlbumId)
        assertNull(artists[2].coverHash)
        // The artist detail fixture predates the fields too.
        assertNull(load<ArtistDetail>("artist-detail.json").artist.coverAlbumId)
        // Search carries them in the same shape.
        val search = json.decodeFromString<MusicSearchResponse>(
            """{"artists":[{"id":"ar1","libraryId":"l","name":"N","albumCount":1,"trackCount":2,"coverAlbumId":"a9","coverHash":"h9"}]}""",
        )
        assertEquals("a9", search.artists.single().coverAlbumId)
        assertEquals("h9", search.artists.single().coverHash)
    }

    @Test
    fun anUnknownMusicViewIsKeptAsTheServerSentIt() {
        assertEquals("playlists", json.decodeFromString<UserPreferences>("""{"musicView":"playlists"}""").musicView)
        assertEquals("podcasts", json.decodeFromString<UserPreferences>("""{"musicView":"podcasts"}""").musicView)
    }

    @Test
    fun bookLayoutIsOptionalOnOlderServers() {
        val old = json.decodeFromString<AdminLibrary>("""{"id":"l1","name":"Books","kind":"book","prefix":"books/"}""")
        assertEquals("folders", old.bookLayout)
        val sermons = json.decodeFromString<AdminLibrary>("""{"id":"l1","name":"M","kind":"book","prefix":"m/","bookLayout":"sermons"}""")
        assertEquals("sermons", sermons.bookLayout)
        assertNull(json.decodeFromString<MeLibrary>("""{"id":"l1","name":"Books","kind":"book","role":"listener"}""").bookLayout)
        assertEquals("sermons", json.decodeFromString<MeLibrary>("""{"id":"l1","name":"M","kind":"book","role":"listener","bookLayout":"sermons"}""").bookLayout)
    }

    @Test
    fun sermonsLibraryIsRecognisedOnlyWhenTheServerSaysSo() {
        fun lib(extra: String) = json.decodeFromString<MeLibrary>("""{"id":"l1","name":"M","kind":"book","role":"listener"$extra}""")
        assertFalse(lib("").isSermons)
        assertFalse(lib(",\"bookLayout\":\"folders\"").isSermons)
        assertTrue(lib(",\"bookLayout\":\"sermons\"").isSermons) // legacy server
        assertTrue(json.decodeFromString<MeLibrary>("""{"id":"l1","name":"M","kind":"sermon","role":"listener","bookLayout":"folders"}""").isSermons)
        assertFalse(json.decodeFromString<MeLibrary>("""{"id":"l1","name":"M","kind":"music","role":"listener","bookLayout":"sermons"}""").isSermons)
        val item = json.decodeFromString<ItemSummary>("""{"id":"b","libraryId":"l","title":"T","publishYear":2024}""")
        assertEquals(2024, item.publishYear)
        assertNull(json.decodeFromString<ItemSummary>("""{"id":"b","libraryId":"l","title":"T"}""").publishYear)
    }

    @Test
    fun bookLayoutIsOnlySentWhenSet() {
        assertFalse("bookLayout" in json.encodeToString(CreateLibraryRequest.serializer(), CreateLibraryRequest("A", "book")))
        assertTrue("\"bookLayout\":\"sermons\"" in json.encodeToString(CreateAdminLibraryRequest.serializer(), CreateAdminLibraryRequest("A", "book", "a/", "sermons")))
        assertTrue("\"kind\":\"sermon\"" in json.encodeToString(CreateLibraryRequest.serializer(), CreateLibraryRequest("A", "sermon")))
        // A rename carries the name and nothing else: the type is fixed at creation.
        assertEquals("""{"name":"B"}""", json.encodeToString(RenameLibraryBody.serializer(), RenameLibraryBody("B")))
    }
}
