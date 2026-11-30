package com.woodarddigital.soundbucket.home

import com.woodarddigital.soundbucket.core.model.HOME_MAX_LIMIT
import com.woodarddigital.soundbucket.core.model.HOME_MAX_PINS
import com.woodarddigital.soundbucket.core.model.HOME_MAX_ROWS
import com.woodarddigital.soundbucket.core.model.HOME_MAX_TITLE
import com.woodarddigital.soundbucket.core.model.HomeKinds
import com.woodarddigital.soundbucket.core.model.HomeLayout
import com.woodarddigital.soundbucket.core.model.HomeRow
import com.woodarddigital.soundbucket.core.model.HomeView
import com.woodarddigital.soundbucket.core.model.Pin
import kotlin.random.Random

// Editing a Home layout, as pure functions: each returns a new layout and leaves the old one alone (the web's
// `lib/home/layout.ts`). Nothing here sends a field the server would refuse: `pins` only on pinned rows, `limit`
// within 1..30, `title` within 1..60, `hidden` only when true.

fun HomeRow.displayTitle(): String = title ?: HomeKinds.defaultTitle(kind)

/** Items a row shows: its limit, or the default of its kind (a pinned row shows all of its pins). */
fun HomeRow.effectiveLimit(): Int =
    if (kind == HomeKinds.PINNED) limit ?: maxOf(1, pins.orEmpty().size) else limit ?: HomeKinds.defaultLimit(kind) ?: 1

fun HomeLayout.canAddRow(): Boolean = rows.size < HOME_MAX_ROWS

/** What a pin is called when no card for it is at hand. */
fun Pin.fallbackLabel(): String = when (type) {
    "liked" -> "Liked songs"
    "view" -> HomeView.fromWire(view)?.title ?: "Screen"
    else -> type.replaceFirstChar { it.uppercase() }
}

private fun HomeLayout.patch(id: String, f: (HomeRow) -> HomeRow) = copy(rows = rows.map { if (it.id == id) f(it) else it })

fun HomeLayout.moveRow(id: String, to: Int): HomeLayout {
    val from = rows.indexOfFirst { it.id == id }
    if (from < 0) return this
    val dest = to.coerceIn(0, rows.lastIndex)
    if (dest == from) return this
    val next = rows.toMutableList()
    next.add(dest, next.removeAt(from))
    return copy(rows = next)
}

fun HomeLayout.shiftRow(id: String, by: Int): HomeLayout = moveRow(id, rows.indexOfFirst { it.id == id } + by)

/** Hidden rows stay in the layout; showing one drops the key rather than sending `hidden: false`. */
fun HomeLayout.toggleHidden(id: String): HomeLayout = patch(id) { it.copy(hidden = if (it.hidden == true) null else true) }

fun HomeLayout.setLimit(id: String, limit: Int): HomeLayout = patch(id) { it.copy(limit = limit.coerceIn(1, HOME_MAX_LIMIT)) }

fun HomeLayout.stepLimit(id: String, by: Int): HomeLayout =
    rows.firstOrNull { it.id == id }?.let { setLimit(id, it.effectiveLimit() + by) } ?: this

/** Blank (or the kind's own title) clears the custom title, so the server's default shows. */
fun HomeLayout.renameRow(id: String, title: String): HomeLayout = patch(id) { row ->
    val t = title.trim().take(HOME_MAX_TITLE)
    row.copy(title = t.takeIf { it.isNotEmpty() && it != HomeKinds.defaultTitle(row.kind) })
}

fun HomeLayout.removeRow(id: String): HomeLayout = copy(rows = rows.filterNot { it.id == id })

private const val ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"

/** `p` and eight base 36 characters: well inside the server's 1..40 `[A-Za-z0-9_-]`. */
fun newRowId(taken: Set<String>, random: Random = Random.Default): String {
    while (true) {
        val id = "p" + String(CharArray(8) { ID_ALPHABET[random.nextInt(ID_ALPHABET.length)] })
        if (id !in taken) return id
    }
}

/** Appends a row of [kind]; a pinned row starts empty (`pins: []`, which the server takes only on a pinned row). */
fun HomeLayout.addRow(kind: String, random: Random = Random.Default): HomeLayout {
    if (!canAddRow()) return this
    val id = newRowId(rows.mapTo(mutableSetOf()) { it.id }, random)
    val row = if (kind == HomeKinds.PINNED) HomeRow(id, kind, pins = emptyList()) else HomeRow(id, kind)
    return copy(rows = rows + row)
}

private fun HomeLayout.withPins(id: String, f: (List<Pin>) -> List<Pin>) =
    patch(id) { if (it.kind == HomeKinds.PINNED) it.copy(pins = f(it.pins.orEmpty())) else it }

fun HomeLayout.addPin(rowId: String, pin: Pin): HomeLayout {
    val row = rows.firstOrNull { it.id == rowId }?.takeIf { it.kind == HomeKinds.PINNED } ?: return this
    val pins = row.pins.orEmpty()
    if (pins.size >= HOME_MAX_PINS || pins.any { it.key == pin.key }) return this
    return withPins(rowId) { it + pin }
}

fun HomeLayout.removePin(rowId: String, pin: Pin): HomeLayout = withPins(rowId) { list -> list.filterNot { it.key == pin.key } }

fun HomeLayout.movePin(rowId: String, from: Int, to: Int): HomeLayout = withPins(rowId) { pins ->
    if (from !in pins.indices) return@withPins pins
    val dest = to.coerceIn(0, pins.lastIndex)
    if (dest == from) return@withPins pins
    val next = pins.toMutableList()
    next.add(dest, next.removeAt(from))
    next
}
