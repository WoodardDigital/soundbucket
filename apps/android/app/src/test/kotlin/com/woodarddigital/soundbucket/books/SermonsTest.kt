package com.woodarddigital.soundbucket.books

import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.PersonRef
import org.junit.Assert.assertEquals
import org.junit.Test

class SermonsTest {
    private fun s(id: String, author: String?, year: Int?, added: Long) = ItemSummary(
        id = id,
        libraryId = "l",
        title = id,
        authors = listOfNotNull(author?.let { PersonRef(it, it) }),
        addedAt = added,
        publishYear = year,
    )

    @Test fun preachersByNameMessagesNewestFirst() {
        val g = groupByPreacher(
            listOf(
                s("a-old", "Zed", 2019, 5),
                s("b1", "alan", null, 1),
                s("a-new", "Zed", 2024, 1),
                s("a-late", "Zed", 2019, 9),
                s("b2", "alan", null, 7),
            ),
        )
        assertEquals(listOf("alan", "Zed"), g.map { it.name })
        assertEquals(listOf("b2", "b1"), g[0].items.map { it.id })
        assertEquals(listOf("a-new", "a-late", "a-old"), g[1].items.map { it.id })
    }

    @Test fun noAuthorGoesLastAndYearBeatsNoYear() {
        val g = groupByPreacher(listOf(s("n", "Alan", null, 100), s("y", "Alan", 2001, 1), s("x", null, 2000, 1)))
        assertEquals(listOf("y", "n"), g[0].items.map { it.id })
        assertEquals(UNKNOWN_PREACHER, g.last().name)
    }

    @Test fun durationText() {
        assertEquals("1h 5m", sermonDuration(3_900_000))
        assertEquals("42m", sermonDuration(2_520_000))
        assertEquals("30s", sermonDuration(30_000))
    }
}
