package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PodcastsRepositoryTest : SyncTestBase() {
    private val gate by lazy { cache() }

    private fun me() = RoomMeRepository(authApi, requestsApi, db.libraryDao(), db.syncStateDao(), gate)

    private fun repo() = RoomPodcastsRepository(
        podcastsApi, db.podcastDao(), db.progressDao(), db.syncStateDao(), me(), gate, time, db.downloadDao(),
    )

    private fun show(id: String, followed: Boolean, latest: Long? = null) =
        """{"id":"$id","libraryId":"lib-p","title":"Show $id","followed":$followed,"latestEpisodeAt":${latest ?: "null"},"addedAt":1}"""

    private fun episode(id: String, pub: Long, podcast: String = "p1", progress: String = "") =
        """{"id":"$id","podcastId":"$podcast","podcastTitle":"Show","libraryId":"lib-p","title":"Ep $id","pubDate":$pub$progress}"""

    private val caps = """"capabilities":{"enabled":true,"preserve":false,"preserveReason":"read_only","discovery":true}"""

    @Test
    fun listSplitsFollowedFromTheRestAndKeepsCapabilities() = runBlocking {
        routes["/api/podcasts"] = {
            json("""{"podcasts":[${show("a", true, 10)},${show("b", true, 50)},${show("c", false)}],"total":3,$caps}""")
        }
        val r = repo()
        assertNull(r.observePodcasts().first().capabilities)
        r.refreshPodcasts()
        val l = r.observePodcasts().first()
        assertEquals(listOf("b", "a"), l.followed.map { it.id })
        assertEquals(listOf("c"), l.others.map { it.id })
        assertTrue(l.capabilities!!.discovery)
        assertEquals("read_only", l.capabilities!!.preserveReason)
        assertEquals("200", requests.single().requestUrl!!.queryParameter("limit"))
        assertEquals(RefreshResult.Ok(false), r.refreshPodcasts())
        time.advance(Ttl.PODCASTS_MS)
        assertEquals(RefreshResult.Ok(true), r.refreshPodcasts())
    }

    @Test
    fun showsMissingFromAFullListAreRemoved() = runBlocking {
        routes["/api/podcasts"] = { json("""{"podcasts":[${show("a", true)},${show("b", true)}],"total":2,$caps}""") }
        val r = repo()
        r.refreshPodcasts()
        routes["/api/podcasts"] = { json("""{"podcasts":[${show("a", true)}],"total":1,$caps}""") }
        r.refreshPodcasts(force = true)
        assertEquals(listOf("a"), r.observePodcasts().first().followed.map { it.id })
    }

    @Test
    fun serviceDisabledFlipsTheFeatureFlagAndSuccessClearsIt() = runBlocking {
        val libs = """{"id":"u1","username":"l","libraries":[{"id":"lib-p","name":"Pods","kind":"podcast","role":"listener","canDownload":false}]}"""
        routes["/api/me"] = { json(libs) }
        val me = me()
        me.refresh()
        assertTrue(me.current().podcastsAvailable)
        routes["/api/podcasts"] = { error(503, "podcasts_disabled") }
        val r = repo()
        val result = r.refreshPodcasts()
        assertEquals(RefreshResult.Error("podcasts_disabled", "podcasts_disabled", 503), result)
        assertFalse(me.current().podcastsAvailable)
        routes["/api/podcasts"] = { json("""{"podcasts":[],"total":0,$caps}""") }
        r.refreshPodcasts(force = true)
        assertTrue(me.current().podcastsAvailable)
    }

    @Test
    fun showDetailAndEpisodeDetail() = runBlocking {
        routes["/api/podcasts/p1"] = {
            json("""{"id":"p1","libraryId":"lib-p","title":"Show","description":"About","canManage":true,"retention":{"kind":"last_n","value":5},"feedUrl":"https://f"}""")
        }
        routes["/api/episodes/e1"] = {
            json("""{"id":"e1","podcastId":"p1","libraryId":"lib-p","title":"Ep","pubDate":1,"description":"Notes","canPin":true,"preserveState":"done","progress":{"positionMs":5,"durationMs":10,"isFinished":false,"updatedAt":3}}""")
        }
        val r = repo()
        r.refreshPodcast("p1")
        val d = r.observePodcast("p1").first()!!
        assertEquals("About", d.description)
        assertEquals(5, d.retention.value)
        assertEquals("https://f", d.feedUrl)
        r.refreshEpisode("e1")
        val e = r.observeEpisode("e1").first()!!
        assertEquals("Notes", e.description)
        assertTrue(e.canPin)
        assertEquals(5L, e.progress!!.positionMs)
        assertEquals(5L, db.progressDao().get(ProgressTargetType.EPISODE, "e1")!!.positionMs)
    }

    @Test
    fun episodesPageThirtyAtATimeAndSortOldestFirstOnRequest() = runBlocking {
        routes["/api/podcasts/p1/episodes"] = { req ->
            val offset = req.requestUrl!!.queryParameter("offset")!!.toInt()
            val newest = req.requestUrl!!.queryParameter("sort") == "newest"
            val eps = (offset until minOf(offset + 30, 45)).map { episode("e$it", pub = if (newest) 1000L - it else it.toLong()) }
            json("""{"episodes":[${eps.joinToString(",")}],"total":45}""")
        }
        val r = repo()
        r.refreshEpisodes("p1", newestFirst = true)
        assertEquals("30", requests.single().requestUrl!!.queryParameter("limit"))
        assertEquals("newest", requests.single().requestUrl!!.queryParameter("sort"))
        assertEquals(30, r.observeEpisodes("p1", true).first().size)
        r.loadMoreEpisodes("p1", newestFirst = true)
        assertEquals("30", requests.last().requestUrl!!.queryParameter("offset"))
        assertEquals(45, r.observeEpisodes("p1", true).first().size)
        assertEquals("e0", r.observeEpisodes("p1", true).first().first().id) // pub 1000 is newest
        assertEquals(PageInfo(45, 45), r.observeEpisodesPaging("p1", true).first())
        // The oldest-first list is its own cache key.
        r.refreshEpisodes("p1", newestFirst = false)
        assertEquals("oldest", requests.last().requestUrl!!.queryParameter("sort"))
        assertEquals(PageInfo(45, 30), r.observeEpisodesPaging("p1", false).first())
    }

    @Test
    fun episodeProgressComesFromTheProgressTable() = runBlocking {
        routes["/api/podcasts/p1/episodes"] = {
            json("""{"episodes":[${episode("e1", 5, progress = ""","progress":{"positionMs":7,"durationMs":10,"isFinished":false,"updatedAt":3}""")}],"total":1}""")
        }
        val r = repo()
        r.refreshEpisodes("p1")
        writer().enqueueProgress("e1", ProgressTargetType.EPISODE, 9, 10, false)
        assertEquals(9L, r.observeEpisodes("p1").first().single().progress!!.positionMs)
    }

    @Test
    fun downloadedEpisodesAreTheCachedOnesWithACompleteDownloadNewestFirst() = runBlocking {
        routes["/api/podcasts/p1/episodes"] = {
            json("""{"episodes":[${episode("e3", 30)},${episode("e2", 20)},${episode("e1", 10)}],"total":3}""")
        }
        val r = repo()
        r.refreshEpisodes("p1")
        assertTrue(r.observeDownloadedEpisodes().first().isEmpty())
        val dao = db.downloadDao()
        for ((id, state) in listOf("e1" to "complete", "e3" to "complete", "e2" to "downloading")) {
            dao.upsert(com.woodarddigital.soundbucket.core.database.entity.DownloadEntity("episode:$id", "episode", id, id, state = state, addedAt = 1))
        }
        assertEquals(listOf("e3", "e1"), r.observeDownloadedEpisodes().first().map { it.id })
    }

    @Test
    fun latestEpisodesComeFromFollowedShowsNewestFirst() = runBlocking {
        routes["/api/podcasts"] = { json("""{"podcasts":[${show("p1", true)},${show("p2", false)}],"total":2,$caps}""") }
        routes["/api/episodes"] = {
            json("""{"episodes":[${episode("e2", 20)},${episode("e1", 10)},${episode("x", 30, podcast = "p2")}],"total":3}""")
        }
        val r = repo()
        r.refreshPodcasts()
        r.refreshLatest()
        val u = requestsTo("/api/episodes").single().requestUrl!!
        assertEquals("true", u.queryParameter("followed"))
        assertEquals("newest", u.queryParameter("sort"))
        assertEquals("30", u.queryParameter("limit"))
        // Only followed shows' episodes are shown.
        assertEquals(listOf("e2", "e1"), r.observeLatestEpisodes().first().map { it.id })
        assertNotNull(r.observeLatestPaging().first().total)
    }
}
