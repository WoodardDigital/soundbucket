package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.data.SmartRuleDraft.RuleDraft
import com.woodarddigital.soundbucket.core.model.SmartRules
import com.woodarddigital.soundbucket.core.network.SoundBucketJson
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The smart-playlist editor logic against the server's rule shapes (packages/api/src/music.ts, docs/API.md). */
class SmartRuleDraftTest {
    private fun fixture(name: String): String =
        checkNotNull(javaClass.classLoader!!.getResourceAsStream("smart/$name")) { "missing fixture $name" }.readBytes().decodeToString()

    private fun tree(text: String): JsonElement = Json.parseToJsonElement(text)

    private fun check(d: SmartRuleDraft.EditorDraft) = SmartRuleDraft.checkDraft(d.copy(name = "x"))

    @Test fun everyRuleKindRoundTripsThroughTheEditorToTheSameJson() {
        val text = fixture("all-kinds.json")
        val rules = SoundBucketJson.decodeFromString(SmartRules.serializer(), text)
        val draft = SmartRuleDraft.draftFromRules("Mix", rules)
        val checked = check(draft)
        assertTrue(checked.ruleErrors.toString(), checked.rulesValid)
        val sent = SoundBucketJson.encodeToString(SmartRules.serializer(), checked.rules!!)
        assertEquals(tree(text), tree(sent))
    }

    @Test fun aRuleBuiltInTheEditorMatchesTheServersShape() {
        val text = fixture("most-played.json")
        val draft = SmartRuleDraft.newDraft().copy(
            rules = listOf(SmartRuleDraft.newRule("plays", "gt", a = "4")), sortField = "plays", sortOrder = "desc",
        )
        val sent = SoundBucketJson.encodeToString(SmartRules.serializer(), check(draft).rules!!)
        assertEquals(tree(text), tree(sent))
    }

    @Test fun numbersGoOutAsWholeNumbersAndNeverCarryADecimalPoint() {
        val rule = SmartRuleDraft.buildRule(SmartRuleDraft.newRule("year", "between", a = "1990", b = "1999")).rule!!
        assertEquals("""{"field":"year","op":"between","value":[1990,1999]}""", SoundBucketJson.encodeToString(com.woodarddigital.soundbucket.core.model.SmartRule.serializer(), rule))
    }

    @Test fun theOperatorsOfAFieldFollowTheServersTable() {
        assertEquals(listOf("contains", "notContains", "is", "isNot"), SmartRuleDraft.opsFor("genre"))
        assertEquals(listOf("eq", "lt", "gt", "between"), SmartRuleDraft.opsFor("year"))
        assertEquals(listOf("inLastDays", "notInLastDays"), SmartRuleDraft.opsFor("added"))
        assertEquals(listOf("inLastDays", "notInLastDays", "never"), SmartRuleDraft.opsFor("lastPlayed"))
        assertEquals(listOf("is"), SmartRuleDraft.opsFor("liked"))
        assertEquals(listOf("is", "isNot"), SmartRuleDraft.opsFor("albumType"))
        assertEquals(SmartRuleDraft.ValueKind.None, SmartRuleDraft.valueKind("lastPlayed", "never"))
    }

    @Test fun badRowsSayWhatIsWrongInPlainWords() {
        fun err(d: RuleDraft) = SmartRuleDraft.buildRule(d).error
        assertEquals("Enter a value.", err(SmartRuleDraft.newRule("title", "is", text = "  ")))
        assertEquals("Enter a number.", err(SmartRuleDraft.newRule("plays", "gt", a = "")))
        assertEquals("Enter both numbers.", err(SmartRuleDraft.newRule("year", "between", a = "1990")))
        assertEquals("The first number can't be bigger than the second.", err(SmartRuleDraft.newRule("year", "between", a = "2000", b = "1990")))
        assertEquals("Enter a whole number of days from 1 to 3650.", err(SmartRuleDraft.newRule("added", "inLastDays", a = "0")))
        assertEquals("Enter a whole number of days from 1 to 3650.", err(SmartRuleDraft.newRule("added", "inLastDays", a = "3651")))
        assertEquals("Pick a library.", err(SmartRuleDraft.newRule("library", "is", text = "")))
        assertEquals("Pick an operator.", err(SmartRuleDraft.newRule("genre", "between")))
        assertEquals("That number is too large.", err(SmartRuleDraft.newRule("plays", "eq", a = "2000000000")))
    }

    @Test fun theLimitMustBeAWholeNumberFromOneTo500() {
        fun limit(v: String) = check(SmartRuleDraft.newDraft().copy(rules = listOf(SmartRuleDraft.newRule("plays", "gt", a = "1")), limit = v))
        assertTrue(limit("500").rulesValid)
        assertEquals("Limit must be a whole number from 1 to 500.", limit("501").limit)
        assertEquals("Limit must be a whole number from 1 to 500.", limit("0").limit)
        assertNull(limit("501").rules)
        assertNull(limit("100").limit)
    }

    @Test fun anEditorNeedsOneToTwentyRulesAndTheNameDoesNotMatterForAPreview() {
        val none = SmartRuleDraft.newDraft().copy(rules = emptyList())
        assertTrue(!SmartRuleDraft.checkDraft(none).rulesValid)
        val many = SmartRuleDraft.newDraft().copy(rules = List(21) { SmartRuleDraft.newRule("plays", "gt", a = "1") })
        assertTrue(!SmartRuleDraft.checkDraft(many).rulesValid)
        val unnamed = SmartRuleDraft.checkDraft(SmartRuleDraft.newDraft().copy(rules = listOf(SmartRuleDraft.newRule("plays", "gt", a = "1"))))
        assertTrue(unnamed.rulesValid)
        assertEquals(NAME_EMPTY_TEXT, unnamed.name)
        assertNotNull(unnamed.rules)
    }

    @Test fun switchingAFieldResetsItsOperatorAndValuesButKeepsTheRow() {
        val row = SmartRuleDraft.newRule("year", "between", a = "1990", b = "1999")
        val next = SmartRuleDraft.withField(row, "genre")
        assertEquals(row.id, next.id)
        assertEquals("contains", next.op)
        assertEquals("", next.a)
    }

    @Test fun templatesBuildValidRulesExceptTheOneThatNeedsAGenre() {
        for (t in SmartRuleDraft.TEMPLATES) {
            val c = SmartRuleDraft.checkDraft(SmartRuleDraft.applyTemplate(SmartRuleDraft.newDraft(), t))
            if (t.id == "liked-in-genre") assertTrue(!c.rulesValid) else assertTrue(t.id, c.rulesValid)
        }
        val keep = SmartRuleDraft.applyTemplate(SmartRuleDraft.newDraft().copy(name = "My mix"), SmartRuleDraft.TEMPLATES[0])
        assertEquals("My mix", keep.name)
        assertEquals("Most played", SmartRuleDraft.applyTemplate(SmartRuleDraft.newDraft(), SmartRuleDraft.TEMPLATES[0]).name)
    }
}
