package com.woodarddigital.soundbucket.core.database

import com.woodarddigital.soundbucket.core.database.entity.EpisodeSummaryRow
import com.woodarddigital.soundbucket.core.database.entity.PodcastSummaryRow
import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PodcastDaoTest : DbTestBase() {
    private val dao get() = db.podcastDao()

    @Test
    fun followedByLatestEpisodeAndNotFollowedByTitle() = runBlocking {
        dao.upsertPodcast(podcast("p1", "Old", followed = true, latest = 100))
        dao.upsertPodcast(podcast("p2", "New", followed = true, latest = 500))
        dao.upsertPodcast(podcast("p3", "Never", followed = true, latest = null))
        dao.upsertPodcast(podcast("p4", "zeta", followed = false))
        dao.upsertPodcast(podcast("p5", "Alpha", followed = false))
        assertEquals(listOf("p2", "p1", "p3"), dao.observeFollowed().first().map { it.id })
        assertEquals(listOf("p5", "p4"), dao.observeNotFollowed().first().map { it.id })
        dao.setFollowed("p4", true)
        assertEquals(4, dao.observeFollowed().first().size)
        assertEquals(5, dao.observeAll().first().size)
        assertEquals(listOf("p5"), dao.searchPodcasts("host p5").map { it.id })
    }

    @Test
    fun summaryUpsertKeepsDetail() = runBlocking {
        dao.upsertPodcast(podcast("p1").copy(description = "Desc", feedUrl = "https://f", detailFetchedAt = 4))
        dao.upsertSummaries(
            listOf(PodcastSummaryRow("p1", "lib-p", "Retitled", null, null, "preserve", 3, 2, 9, true, "ok", null, 1)),
        )
        val p = dao.getById("p1")!!
        assertEquals("Retitled", p.title)
        assertEquals("preserve", p.storageMode)
        assertEquals("Desc", p.description)
        assertEquals(4L, p.detailFetchedAt)
    }

    @Test
    fun episodesNewestOrOldestWithProgress() = runBlocking {
        dao.upsertPodcast(podcast("p1"))
        dao.upsertEpisode(episode("e1", "p1", 100))
        dao.upsertEpisode(episode("e2", "p1", 300))
        dao.upsertEpisode(episode("e3", "p1", 200))
        dao.upsertEpisode(episode("x", "p9", 999))
        db.progressDao().upsertIfNewer(progress("e3", positionMs = 50, at = 5, type = ProgressTargetType.EPISODE))
        // A book with the same id must not leak into episode progress.
        db.progressDao().upsertIfNewer(progress("e2", positionMs = 77, at = 5, type = ProgressTargetType.BOOK))

        assertEquals(listOf("e2", "e3", "e1"), dao.observeEpisodes("p1").first().map { it.episode.id })
        assertEquals(listOf("e1", "e3", "e2"), dao.observeEpisodes("p1", newestFirst = false).first().map { it.episode.id })
        assertEquals(listOf("e2", "e3"), dao.observeEpisodes("p1", limit = 2).first().map { it.episode.id })
        val e3 = dao.observeEpisode("e3").first()!!
        assertEquals(50L, e3.progress!!.positionMs)
        assertNull(dao.observeEpisode("e2").first()!!.progress)
    }

    @Test
    fun followedEpisodesNewestFirstAndSearch() = runBlocking {
        dao.upsertPodcast(podcast("p1", followed = true))
        dao.upsertPodcast(podcast("p2", followed = false))
        dao.upsertEpisode(episode("e1", "p1", 100, title = "Moon landing"))
        dao.upsertEpisode(episode("e2", "p2", 900))
        dao.upsertEpisode(episode("e3", "p1", 200))
        assertEquals(listOf("e3", "e1"), dao.observeFollowedEpisodes().first().map { it.episode.id })
        assertEquals(listOf("e1"), dao.observeFollowedEpisodes(limit = 5).first().drop(1).map { it.episode.id })
        assertEquals(listOf("e1"), dao.searchEpisodes("moon").map { it.id })
        assertEquals(setOf("e1", "e3"), dao.searchEpisodes("Show p1").map { it.id }.toSet())
    }

    @Test
    fun episodeSummaryUpsertKeepsDetail() = runBlocking {
        dao.upsertEpisode(episode("e1", "p1", 1).copy(description = "Notes", preserveState = "done", detailFetchedAt = 3))
        dao.upsertEpisodeSummaries(
            listOf(
                EpisodeSummaryRow("e1", "p1", "Show p1", "lib-p", "Edited", 1, 5, "audio", 1, 2, "full", false, true, false, true, null),
            ),
        )
        val e = dao.getEpisode("e1")!!
        assertEquals("Edited", e.title)
        assertEquals(true, e.preserved)
        assertEquals("Notes", e.description)
        dao.deleteEpisodesOf("p1")
        assertNull(dao.getEpisode("e1"))
    }

    @Test
    fun episodeSummaryStateIsStoredOnlyWhenSentAndNeverWipedByOneWithout() = runBlocking {
        val row = EpisodeSummaryRow("e1", "p1", "Show p1", "lib-p", "T", 1, 5, "audio", 1, 2, "full", false, false, false, true, null)
        dao.upsertEpisodeSummaries(listOf(row), mapOf("e1" to "running"))
        assertEquals("running", dao.getEpisode("e1")!!.preserveState)
        dao.upsertEpisodeSummaries(listOf(row.copy(title = "T2")))
        assertEquals("running", dao.getEpisode("e1")!!.preserveState)
        assertEquals("T2", dao.getEpisode("e1")!!.title)
        dao.upsertEpisodeSummaries(listOf(row), mapOf("e1" to "failed"))
        assertEquals("failed", dao.getEpisode("e1")!!.preserveState)
    }
}
