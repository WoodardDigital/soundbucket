package com.woodarddigital.soundbucket.core.download

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AutoRulePlannerTest {
    private val day = AutoRulePlanner.DAY_MS
    private val now = 100 * day

    private fun ep(id: String, finished: Boolean = false, trailer: Boolean = false, can: Boolean = true, size: Long = 0, inProgress: Boolean = false) =
        EpisodeCandidate(id, trailer, finished, inProgress, can, size)

    private fun own(
        id: String,
        auto: Boolean = true,
        complete: Boolean = true,
        finished: Boolean = false,
        inProgress: Boolean = false,
        playedAt: Long? = null,
    ) = OwnedEpisode(id, auto, complete, inProgress, finished, playedAt, 1)

    private fun plan(keep: Int, days: Int?, eps: List<EpisodeCandidate>, owned: List<OwnedEpisode> = emptyList(), tomb: Set<String> = emptySet()) =
        AutoRulePlanner.podcast(keep, days, eps, owned, tomb, now)

    @Test fun fetchesTheNewestNUnplayed() {
        val p = plan(2, null, listOf(ep("e5"), ep("e4"), ep("e3"), ep("e2")))
        assertEquals(listOf("e5", "e4"), p.fetch.map { it.id })
    }

    @Test fun playedEpisodesAndTrailersDoNotCountTowardsN() {
        val p = plan(2, null, listOf(ep("e5", finished = true), ep("t", trailer = true), ep("e4"), ep("e3"), ep("e2")))
        assertEquals(listOf("e4", "e3"), p.fetch.map { it.id })
    }

    @Test fun episodesTheAccountCannotDownloadAreSkipped() {
        assertEquals(listOf("e4"), plan(1, null, listOf(ep("e5", can = false), ep("e4"))).fetch.map { it.id })
    }

    @Test fun neverFetchesWhatIsAlreadyHereOrWasRemovedByHand() {
        val p = plan(3, null, listOf(ep("e3"), ep("e2"), ep("e1")), owned = listOf(own("e3", auto = false, complete = false)), tomb = setOf("episode:e2"))
        assertEquals(listOf("e1"), p.fetch.map { it.id })
    }

    @Test fun anOffRuleDoesNothing() {
        val p = plan(0, null, listOf(ep("e1")), owned = listOf(own("e0")))
        assertTrue(p.fetch.isEmpty() && p.drop.isEmpty())
    }

    @Test fun dropsRuleMadeUnplayedCopiesThatFellOutOfTheNewestN() {
        val p = plan(1, null, listOf(ep("e3"), ep("e2")), owned = listOf(own("e2"), own("e1", auto = false)))
        assertEquals(listOf("e3"), p.fetch.map { it.id })
        // e2 is the rule's and now outside the newest 1; e1 is the user's own download and stays
        assertEquals(listOf("e2"), p.drop)
    }

    @Test fun neverDropsAnEpisodeInProgress() {
        val p = plan(1, null, listOf(ep("e3"), ep("e2", inProgress = true)), owned = listOf(own("e2", inProgress = true)))
        assertTrue(p.drop.isEmpty())
    }

    @Test fun playedCopiesGoOnlyAfterTheirDays() {
        val owned = listOf(
            own("old", finished = true, playedAt = now - 8 * day),
            own("recent", finished = true, playedAt = now - 2 * day),
            own("unknown", finished = true, playedAt = null),
        )
        val p = plan(1, 7, listOf(ep("new")), owned = owned)
        assertEquals(listOf("old"), p.drop)
    }

    @Test fun playedCopiesStayWhenThereIsNoDeleteAfterSetting() {
        val p = plan(1, null, listOf(ep("new")), owned = listOf(own("old", finished = true, playedAt = now - 90 * day)))
        assertTrue(p.drop.isEmpty())
    }

    @Test fun anIncompleteCopyIsNeverDropped() {
        assertTrue(plan(1, null, listOf(ep("e3")), owned = listOf(own("e2", complete = false))).drop.isEmpty())
    }

    @Test fun theBudgetStopsAtTheFirstEpisodeThatDoesNotFit() {
        val c = listOf(ep("a", size = 40), ep("b", size = 70), ep("c", size = 10))
        assertEquals(listOf("a"), AutoRulePlanner.withinBudget(c, 100).map { it.id })
        assertEquals(listOf("a", "b", "c"), AutoRulePlanner.withinBudget(c, 1000).map { it.id })
        assertTrue(AutoRulePlanner.withinBudget(c, 0).isEmpty())
        assertEquals(3, AutoRulePlanner.withinBudget(c, Long.MAX_VALUE).size)
    }

    @Test fun finishedEpisodesAreSweptByTheGlobalSetting() {
        val owned = listOf(
            own("a", finished = true, playedAt = now - 2 * day),
            own("b", finished = true, playedAt = now - 1000),
            own("c", finished = false),
            own("d", finished = true, playedAt = now - 5 * day, complete = false),
        )
        assertEquals(listOf("a"), AutoRulePlanner.finishedToRemove(owned, day, now))
        assertEquals(listOf("a", "b"), AutoRulePlanner.finishedToRemove(owned, 0L, now))
        assertTrue(AutoRulePlanner.finishedToRemove(owned, null, now).isEmpty())
    }
}
