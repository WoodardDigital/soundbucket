package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.SmartRule
import com.woodarddigital.soundbucket.core.model.SmartRules
import com.woodarddigital.soundbucket.core.model.SmartSort
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive

/**
 * The smart-playlist editor's logic, kept out of the composables so it can be tested: the field and operator tables,
 * the draft (every input is a string or a flag, as typed), validation and the conversion to and from the API's
 * [SmartRules]. It follows `apps/web/src/lib/music/smart-rules.ts` and `packages/api/src/music.ts`.
 */
object SmartRuleDraft {
    enum class ValueKind { Text, Number, Days, None, Bool, Library, AlbumType }

    data class Field(val key: String, val label: String)

    val FIELDS = listOf(
        Field("genre", "Genre"), Field("artist", "Artist"), Field("albumArtist", "Album artist"), Field("album", "Album"),
        Field("title", "Title"), Field("year", "Year"), Field("plays", "Plays"), Field("durationSec", "Length (seconds)"),
        Field("added", "Added"), Field("lastPlayed", "Last played"), Field("liked", "Liked"), Field("library", "Library"),
        Field("albumType", "Album type"),
    )

    private val TEXT_FIELDS = setOf("genre", "artist", "albumArtist", "album", "title")
    private val NUMBER_FIELDS = setOf("year", "plays", "durationSec")

    val OP_LABELS = mapOf(
        "is" to "is", "isNot" to "is not", "contains" to "contains", "notContains" to "does not contain",
        "eq" to "equals", "lt" to "is less than", "gt" to "is more than", "between" to "is between",
        "inLastDays" to "is in the last", "notInLastDays" to "is not in the last", "never" to "never",
    )

    val ALBUM_TYPES = listOf("album", "ep", "single", "compilation")
    val DAY_PRESETS = listOf(7, 30, 90, 365)
    const val DAYS_MAX = 3650
    const val LIMIT_MAX = 500
    const val LIMIT_DEFAULT = 100
    const val MAX_RULES = 20

    val SORT_FIELDS = listOf(
        Field("added", "Date added"), Field("title", "Title"), Field("artist", "Artist"), Field("album", "Album"),
        Field("year", "Year"), Field("plays", "Plays"), Field("lastPlayed", "Last played"), Field("liked", "Date liked"),
        Field("random", "Random"),
    )

    /** The operators valid for [field], in the order they are offered. */
    fun opsFor(field: String): List<String> = when {
        field in TEXT_FIELDS -> listOf("contains", "notContains", "is", "isNot")
        field in NUMBER_FIELDS -> listOf("eq", "lt", "gt", "between")
        field == "added" -> listOf("inLastDays", "notInLastDays")
        field == "lastPlayed" -> listOf("inLastDays", "notInLastDays", "never")
        field == "liked" -> listOf("is")
        else -> listOf("is", "isNot")
    }

    fun valueKind(field: String, op: String): ValueKind = when {
        field in TEXT_FIELDS -> ValueKind.Text
        field in NUMBER_FIELDS -> ValueKind.Number
        field == "added" || field == "lastPlayed" -> if (op == "never") ValueKind.None else ValueKind.Days
        field == "liked" -> ValueKind.Bool
        field == "library" -> ValueKind.Library
        else -> ValueKind.AlbumType
    }

    /** [id] is a stable key for the list and is never sent. [text] holds the text, a library id or an album type. */
    data class RuleDraft(
        val id: Int,
        val field: String,
        val op: String,
        val text: String = "",
        val a: String = "",
        val b: String = "",
        val flag: Boolean = true,
    )

    data class EditorDraft(
        val name: String = "",
        val match: String = "all",
        val rules: List<RuleDraft> = listOf(newRule("genre")),
        val sortField: String = "added",
        val sortOrder: String = "desc",
        val limit: String = LIMIT_DEFAULT.toString(),
    )

    private var nextId = 1

    @Synchronized
    fun newRule(field: String = "genre", op: String = opsFor(field).first(), text: String? = null, a: String = "", b: String = "", flag: Boolean = true) =
        RuleDraft(nextId++, field, op, text ?: if (field == "albumType") "album" else "", a, b, flag)

    /** The same row switched to another field, with its operator and values reset. */
    fun withField(rule: RuleDraft, field: String): RuleDraft = newRule(field).copy(id = rule.id)

    fun newDraft() = EditorDraft()

    data class RuleResult(val rule: SmartRule?, val error: String?)

    private const val NUM_LIMIT = 1e9

    private fun parseNum(s: String): Double? = s.trim().takeIf { it.isNotEmpty() }?.toDoubleOrNull()?.takeIf { it.isFinite() }

    private fun num(d: Double): JsonPrimitive = if (d == Math.rint(d) && Math.abs(d) < 1e15) JsonPrimitive(d.toLong()) else JsonPrimitive(d)

    /** One rule row to an API rule, or the message to show next to it. */
    fun buildRule(d: RuleDraft): RuleResult {
        fun fail(e: String) = RuleResult(null, e)
        fun ok(r: SmartRule) = RuleResult(r, null)
        if (d.op !in opsFor(d.field)) return fail("Pick an operator.")
        return when (valueKind(d.field, d.op)) {
            ValueKind.Text ->
                if (d.text.isBlank()) fail("Enter a value.") else ok(SmartRule(d.field, d.op, JsonPrimitive(d.text.trim())))
            ValueKind.Number -> {
                val a = parseNum(d.a) ?: return fail("Enter a number.")
                if (Math.abs(a) > NUM_LIMIT) return fail("That number is too large.")
                if (d.op == "between") {
                    val b = parseNum(d.b) ?: return fail("Enter both numbers.")
                    if (Math.abs(b) > NUM_LIMIT) return fail("That number is too large.")
                    if (a > b) return fail("The first number can't be bigger than the second.")
                    ok(SmartRule(d.field, "between", JsonArray(listOf(num(a), num(b)))))
                } else {
                    ok(SmartRule(d.field, d.op, num(a)))
                }
            }
            ValueKind.Days -> {
                val n = parseNum(d.a)
                if (n == null || n != Math.rint(n) || n < 1 || n > DAYS_MAX) fail("Enter a whole number of days from 1 to $DAYS_MAX.")
                else ok(SmartRule(d.field, d.op, JsonPrimitive(n.toInt())))
            }
            ValueKind.None -> ok(SmartRule("lastPlayed", "never"))
            ValueKind.Bool -> ok(SmartRule("liked", "is", JsonPrimitive(d.flag)))
            ValueKind.Library -> if (d.text.isEmpty()) fail("Pick a library.") else ok(SmartRule("library", d.op, JsonPrimitive(d.text)))
            ValueKind.AlbumType ->
                if (d.text !in ALBUM_TYPES) fail("Pick an album type.") else ok(SmartRule("albumType", d.op, JsonPrimitive(d.text)))
        }
    }

    data class DraftCheck(
        val rules: SmartRules?,
        val name: String?,
        /** One entry per rule row: the message, or null when the row is fine. */
        val ruleErrors: List<String?>,
        val limit: String?,
        /** The rules and limit are valid (the name does not matter for a preview). */
        val rulesValid: Boolean,
    )

    fun checkDraft(d: EditorDraft): DraftCheck {
        val built = d.rules.map(::buildRule)
        val ruleErrors = built.map { it.error }
        val limitNum = parseNum(d.limit)
        val limitError = if (limitNum == null || limitNum != Math.rint(limitNum) || limitNum < 1 || limitNum > LIMIT_MAX) {
            "Limit must be a whole number from 1 to $LIMIT_MAX."
        } else null
        val countError = d.rules.isEmpty() || d.rules.size > MAX_RULES
        val valid = !countError && ruleErrors.all { it == null } && limitError == null
        val rules = if (valid) SmartRules(d.match, built.map { it.rule!! }, SmartSort(d.sortField, d.sortOrder), limitNum!!.toInt()) else null
        return DraftCheck(rules, if (d.name.isBlank()) NAME_EMPTY_TEXT else null, ruleErrors, limitError, valid)
    }

    /** Loads saved rules into the editor. */
    fun draftFromRules(name: String, r: SmartRules) = EditorDraft(
        name = name, match = r.match, rules = r.rules.map(::ruleToDraft), sortField = r.sort.field, sortOrder = r.sort.order,
        limit = r.limit.toString(),
    )

    private fun numText(e: JsonElement?): String {
        val p = e as? JsonPrimitive ?: return ""
        return p.intOrNull?.toString() ?: p.doubleOrNull?.toString() ?: p.contentOrNull.orEmpty()
    }

    private fun ruleToDraft(r: SmartRule): RuleDraft {
        val base = newRule(r.field).copy(op = r.op)
        val v = r.value
        return when {
            r.field == "liked" -> base.copy(flag = (v as? JsonPrimitive)?.booleanOrNull ?: true)
            r.op == "never" -> base
            r.field in NUMBER_FIELDS ->
                if (r.op == "between") {
                    val arr = runCatching { v!!.jsonArray }.getOrNull()
                    base.copy(a = numText(arr?.getOrNull(0)), b = numText(arr?.getOrNull(1)))
                } else base.copy(a = numText(v))
            r.field == "added" || r.field == "lastPlayed" -> base.copy(a = numText(v))
            else -> base.copy(text = runCatching { v!!.jsonPrimitive.content }.getOrDefault(""))
        }
    }

    data class Template(val id: String, val label: String, val build: () -> EditorDraft)

    private fun tpl(match: String, rules: List<RuleDraft>, sortField: String, sortOrder: String) =
        EditorDraft(match = match, rules = rules, sortField = sortField, sortOrder = sortOrder)

    val TEMPLATES = listOf(
        Template("most-played", "Most played") { tpl("all", listOf(newRule("plays", "gt", a = "4")), "plays", "desc") },
        Template("never-played", "Never played") { tpl("all", listOf(newRule("lastPlayed", "never")), "added", "desc") },
        Template("added-this-month", "Added this month") { tpl("all", listOf(newRule("added", "inLastDays", a = "30")), "added", "desc") },
        Template("liked-in-genre", "Liked in a genre") {
            tpl("all", listOf(newRule("liked", "is", flag = true), newRule("genre", "is", text = "")), "added", "desc")
        },
        Template("forgotten-favourites", "Forgotten favourites") {
            tpl("all", listOf(newRule("plays", "gt", a = "4"), newRule("lastPlayed", "notInLastDays", a = "180")), "plays", "desc")
        },
    )

    /** Fills the editor from a template, keeping a name the person typed (else the playlist is named after the template). */
    fun applyTemplate(d: EditorDraft, t: Template): EditorDraft {
        val typed = d.name.isNotBlank() && TEMPLATES.none { it.label == d.name.trim() }
        return t.build().copy(name = if (typed) d.name else t.label)
    }
}
