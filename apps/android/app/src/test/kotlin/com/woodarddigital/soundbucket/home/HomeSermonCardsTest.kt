package com.woodarddigital.soundbucket.home

import com.woodarddigital.soundbucket.core.data.HomeData
import com.woodarddigital.soundbucket.core.model.HomeCard
import com.woodarddigital.soundbucket.core.model.HomeCardProgress
import com.woodarddigital.soundbucket.core.model.HomeKinds
import com.woodarddigital.soundbucket.core.model.HomeResolvedRow
import com.woodarddigital.soundbucket.core.model.ItemProgress
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.PersonRef
import com.woodarddigital.soundbucket.core.model.SermonProgress
import com.woodarddigital.soundbucket.core.model.SermonSummary
import com.woodarddigital.soundbucket.nav.BookDetail
import com.woodarddigital.soundbucket.nav.SermonDetail
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Continue Listening cards of kind "sermon" read as sermons and open Sermon detail, not Book detail. */
class HomeSermonCardsTest {
    private val sermonCard = SermonSummary(
        id = "s1",
        libraryId = "lib-sermons",
        title = "Grace Abounding",
        preacher = PersonRef("p1", "Pastor Example"),
        durationMs = 2_520_000,
        progress = SermonProgress(1_260_000, 2_520_000, played = false, updatedAt = 5),
    )

    @Test fun theFixedStripShowsThePreacherAndOpensTheSermon() {
        val feed = runBlocking {
            buildFeed(HomeData(continueListening = listOf(sermonCard)), { _, _ -> error("a sermon has no chapters") }, 0)
        }
        val card = feed.continueCards.single()
        assertTrue(card.isSermon)
        assertFalse(card.isEpisode)
        assertEquals("s1", card.targetId)
        assertEquals("Pastor Example · 21m left", card.subtitle)
        assertEquals(50, card.percent)
    }

    @Test fun aPlayedSermonReadsAsComplete() {
        val played = sermonCard.copy(preacher = null, progress = SermonProgress(100, 2_520_000, played = true, updatedAt = 6))
        val card = runBlocking { buildFeed(HomeData(continueListening = listOf(played)), { _, _ -> null }, 0) }.continueCards.single()
        assertEquals(100, card.percent)
        assertTrue(card.subtitle.startsWith("Sermon · "))
    }

    @Test fun aBookCardStaysABook() {
        val book = ItemSummary(
            id = "b1", libraryId = "lib-b", title = "Book", durationMs = 2_520_000,
            progress = ItemProgress(1_260_000, 2_520_000, false, 5),
        )
        val card = runBlocking { buildFeed(HomeData(continueListening = listOf(book)), { _, _ -> 3 }, 0) }.continueCards.single()
        assertFalse(card.isSermon)
        assertEquals("Chapter 3 · 21m left", card.subtitle)
    }

    @Test fun aCustomizedRowDrawsASermonCardToo() {
        val row = HomeResolvedRow(
            "r1", HomeKinds.CONTINUE, "Continue",
            listOf(
                HomeCard(
                    type = "sermon", id = "s1", title = "Grace Abounding", subtitle = "Pastor Example", durationMs = 2_520_000,
                    progress = HomeCardProgress(positionMs = 252_000, durationMs = 2_520_000),
                ),
                HomeCard(
                    type = "sermon", id = "s2", title = "Faith and Works", durationMs = 2_520_000,
                    progress = HomeCardProgress(positionMs = 2_520_000, durationMs = 2_520_000, played = true),
                ),
            ),
        )
        val ui = runBlocking { buildRow(row, { _, _ -> error("no chapters") }, 0) }
        val (open, done) = ui.continueCards
        assertTrue(open.isSermon)
        assertEquals("Pastor Example · 37m left", open.subtitle)
        assertEquals(10, open.percent)
        assertEquals(100, done.percent)
    }

    @Test fun aSermonShortcutTileOpensSermonDetail() {
        val row = HomeResolvedRow(
            "shortcuts", HomeKinds.SHORTCUTS, "Jump back in",
            listOf(
                HomeCard(type = "sermon", kind = "sermon", id = "s1", title = "Faith", coverId = null),
                HomeCard(type = "book", kind = "book", id = "b1", title = "Emma"),
            ),
        )
        val tiles = runBlocking { buildRow(row, { _, _ -> null }, 0) }.tiles
        assertEquals(listOf("sermon", "book"), tiles.map { it.kind })
        assertEquals(SermonDetail("s1"), (tiles[0].target as HomeTarget).route())
        assertEquals(BookDetail("b1"), (tiles[1].target as HomeTarget).route())
    }

    @Test fun aSermonTargetOpensSermonDetail() {
        assertEquals(SermonDetail("s1"), HomeTarget.Sermon("s1").route())
        assertEquals(BookDetail("b1"), HomeTarget.Book("b1").route())
        assertEquals(HomeTarget.Sermon("s1"), HomeCard(type = "sermon", id = "s1").target())
    }
}
