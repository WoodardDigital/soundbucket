package com.woodarddigital.soundbucket.home

import com.woodarddigital.soundbucket.core.model.HOME_MAX_PINS
import com.woodarddigital.soundbucket.core.model.HOME_MAX_ROWS
import com.woodarddigital.soundbucket.core.model.HomeKinds
import com.woodarddigital.soundbucket.core.model.HomeLayout
import com.woodarddigital.soundbucket.core.model.HomeRow
import com.woodarddigital.soundbucket.core.model.Pin
import kotlin.random.Random
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** Editing a layout: pure functions, so the rules the server enforces are enforced before a save. */
class HomeLayoutEditTest {
    private val base = HomeLayout.default()
    private fun ids(l: HomeLayout) = l.rows.map { it.id }

    @Test fun rowsMoveUpAndDownAndStopAtTheEnds() {
        assertEquals(listOf("shortcuts", "new_episodes", "continue", "recently_added"), ids(base.shiftRow("continue", 1)))
        assertEquals(listOf("continue", "shortcuts", "new_episodes", "recently_added"), ids(base.shiftRow("continue", -1)))
        assertSame(base, base.shiftRow("shortcuts", -1))
        assertEquals(ids(base), ids(base.shiftRow("recently_added", 1)))
        assertEquals(ids(base), ids(base.shiftRow("nope", 1)))
    }

    @Test fun hidingSendsHiddenTrueAndShowingDropsTheKey() {
        val hidden = base.toggleHidden("continue")
        assertEquals(true, hidden.rows[1].hidden)
        assertNull(hidden.toggleHidden("continue").rows[1].hidden)
    }

    @Test fun theLimitStartsFromTheKindsDefaultAndStaysInOneToThirty() {
        assertEquals(12, base.rows[1].effectiveLimit())
        assertEquals(13, base.stepLimit("continue", 1).rows[1].limit)
        assertEquals(7, base.stepLimit("shortcuts", -1).rows[0].limit)
        var l = base
        repeat(40) { l = l.stepLimit("recently_added", 1) }
        assertEquals(30, l.rows[3].limit)
        repeat(40) { l = l.stepLimit("recently_added", -1) }
        assertEquals(1, l.rows[3].limit)
        assertEquals(30, base.setLimit("continue", 99).rows[1].limit)
        assertEquals(1, base.setLimit("continue", 0).rows[1].limit)
    }

    @Test fun defaultLimitsAndTitlesPerKind() {
        assertEquals(
            listOf(8, 12, 6, 6, 10, 20, null),
            listOf("shortcuts", "continue", "continue_books", "continue_podcasts", "new_episodes", "recently_added", "pinned")
                .map { HomeKinds.defaultLimit(it) },
        )
        assertEquals("Jump back in", HomeRow("a", "shortcuts").displayTitle())
        assertEquals("Mine", HomeRow("a", "shortcuts", title = "Mine").displayTitle())
    }

    @Test fun renamingKeepsACustomTitleAndEmptyOrDefaultClearsIt() {
        assertEquals("Mine", base.renameRow("continue", "  Mine ").rows[1].title)
        assertNull(base.renameRow("continue", "Mine").renameRow("continue", "   ").rows[1].title)
        assertNull(base.renameRow("continue", "Continue listening").rows[1].title)
        assertEquals(60, base.renameRow("continue", "x".repeat(100)).rows[1].title!!.length)
    }

    @Test fun addingAPinnedRowStartsItEmptyAndOtherKindsCarryNoPins() {
        val l = base.addRow(HomeKinds.PINNED, Random(1)).addRow(HomeKinds.CONTINUE_BOOKS, Random(2))
        val pinned = l.rows[4]
        assertEquals(HomeKinds.PINNED, pinned.kind)
        assertEquals(emptyList<Pin>(), pinned.pins)
        assertNull(l.rows[5].pins)
        assertTrue(pinned.id.matches(Regex("^[A-Za-z0-9_-]{1,40}$")))
        assertTrue(pinned.id.startsWith("p"))
        assertEquals(l.rows.size, l.rows.map { it.id }.toSet().size)
    }

    @Test fun rowIdsNeverRepeat() {
        val taken = mutableSetOf<String>()
        val random = Random(7)
        repeat(200) { assertTrue(taken.add(newRowId(taken, random))) }
    }

    @Test fun homeHoldsTwentyRows() {
        var l = HomeLayout(1, emptyList())
        repeat(HOME_MAX_ROWS + 5) { l = l.addRow(HomeKinds.RECENTLY_ADDED) }
        assertEquals(HOME_MAX_ROWS, l.rows.size)
        assertFalse(l.canAddRow())
        assertTrue(l.removeRow(l.rows.first().id).canAddRow())
    }

    @Test fun deletingARowRemovesIt() {
        assertEquals(listOf("shortcuts", "new_episodes", "recently_added"), ids(base.removeRow("continue")))
    }

    private fun pinnedLayout() = HomeLayout(1, listOf(HomeRow("p", HomeKinds.PINNED, pins = emptyList())))

    @Test fun pinsAreAddedOnceInOrder() {
        val l = pinnedLayout().addPin("p", Pin.book("b1")).addPin("p", Pin.liked()).addPin("p", Pin.book("b1"))
        assertEquals(listOf("book:b1", "liked"), l.rows[0].pins!!.map { it.key })
    }

    @Test fun aRowHoldsThirtyPins() {
        var l = pinnedLayout()
        repeat(HOME_MAX_PINS + 4) { l = l.addPin("p", Pin.book("b$it")) }
        assertEquals(HOME_MAX_PINS, l.rows[0].pins!!.size)
        assertSame(l, l.addPin("p", Pin.book("late")))
    }

    @Test fun pinsGoOnlyInPinnedRows() {
        val l = base.addPin("continue", Pin.liked())
        assertNull(l.rows[1].pins)
    }

    @Test fun pinsMoveAndAreRemoved() {
        val l = pinnedLayout().addPin("p", Pin.book("a")).addPin("p", Pin.book("b")).addPin("p", Pin.book("c"))
        assertEquals(listOf("book:b", "book:a", "book:c"), l.movePin("p", 1, 0).rows[0].pins!!.map { it.key })
        assertEquals(listOf("book:a", "book:c", "book:b"), l.movePin("p", 1, 2).rows[0].pins!!.map { it.key })
        assertEquals(listOf("book:a", "book:b", "book:c"), l.movePin("p", 2, 3).rows[0].pins!!.map { it.key })
        assertEquals(listOf("book:a", "book:c"), l.removePin("p", Pin.book("b")).rows[0].pins!!.map { it.key })
    }

    @Test fun anEditNeverChangesTheLayoutItWasGiven() {
        val before = base.toString()
        base.shiftRow("continue", 1).toggleHidden("continue").stepLimit("continue", 1).renameRow("continue", "x").addRow("pinned").removeRow("continue")
        assertEquals(before, base.toString())
    }
}
