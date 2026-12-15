package com.woodarddigital.soundbucket.books

import com.woodarddigital.soundbucket.core.model.ItemSummary
import java.text.Collator
import java.util.Locale

const val UNKNOWN_PREACHER = "Unknown preacher"
const val SERMONS_SEARCH_HINT = "Search title or preacher"
const val SERMONS_EMPTY = "No sermons match. Try another search."
const val SERMONS_ERROR_OTHER = "Couldn't load sermons."

data class PreacherGroup(val name: String, val items: List<ItemSummary>)

/** Newest first: publish year, then when it was added. Messages with no year come after those with one. */
val NewestFirst: Comparator<ItemSummary> =
    compareByDescending<ItemSummary> { it.publishYear ?: Int.MIN_VALUE }
        .thenByDescending { it.addedAt }
        .thenBy { it.title }

/**
 * Sermons grouped by preacher (the book's first author), preachers sorted by name, messages newest first within each.
 * Messages with no author go in a final [UNKNOWN_PREACHER] group. Same rules as `apps/web/src/lib/sermons.ts`.
 */
fun groupByPreacher(items: List<ItemSummary>): List<PreacherGroup> {
    val byName = LinkedHashMap<String, MutableList<ItemSummary>>()
    val none = mutableListOf<ItemSummary>()
    for (item in items) {
        val name = item.authors.firstOrNull()?.name?.trim()
        if (name.isNullOrEmpty()) none += item else byName.getOrPut(name) { mutableListOf() } += item
    }
    val collator = Collator.getInstance(Locale.ROOT).apply { strength = Collator.PRIMARY }
    val groups = byName.entries
        .sortedWith { a, b -> collator.compare(a.key, b.key) }
        .map { (name, list) -> PreacherGroup(name, list.sortedWith(NewestFirst)) }
    return if (none.isEmpty()) groups else groups + PreacherGroup(UNKNOWN_PREACHER, none.sortedWith(NewestFirst))
}
