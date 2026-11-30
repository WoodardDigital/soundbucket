package com.woodarddigital.soundbucket.books

import com.woodarddigital.soundbucket.core.model.ItemSummary
import java.text.Collator
import java.util.Locale

const val NO_SERIES = "No series"

data class SeriesGroup(val name: String, val items: List<ItemSummary>)

private val LEADING_NUMBER = Regex("""^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?""")

/** JavaScript's `parseFloat` on a sequence label like `2`, `1.5` or `3 (omnibus)`; infinity when there is no number. */
private fun sequenceOf(item: ItemSummary, seriesName: String): Double {
    val raw = item.series.firstOrNull { it.name == seriesName }?.sequence ?: return Double.POSITIVE_INFINITY
    val m = LEADING_NUMBER.find(raw) ?: return Double.POSITIVE_INFINITY
    return m.value.trim().toDoubleOrNull()?.takeIf { it.isFinite() } ?: Double.POSITIVE_INFINITY
}

/**
 * Groups books by their first series. Series are ordered by name, books within a series by sequence number (books
 * without one last, in the incoming order), and books with no series go in a final "No series" group.
 * Ported from `apps/web/src/lib/series.ts`.
 */
fun groupBySeries(items: List<ItemSummary>): List<SeriesGroup> {
    val bySeries = LinkedHashMap<String, MutableList<ItemSummary>>()
    val none = mutableListOf<ItemSummary>()
    for (item in items) {
        val name = item.series.firstOrNull()?.name
        if (name.isNullOrEmpty()) {
            none += item
        } else {
            bySeries.getOrPut(name) { mutableListOf() } += item
        }
    }
    val collator = Collator.getInstance(Locale.ROOT)
    val groups = bySeries.entries
        .sortedWith { a, b -> collator.compare(a.key, b.key) }
        .map { (name, list) ->
            // sortedWith is stable, so equal sequences keep the incoming order.
            SeriesGroup(name, list.sortedWith(compareBy { sequenceOf(it, name) }))
        }
    return if (none.isEmpty()) groups else groups + SeriesGroup(NO_SERIES, none)
}
