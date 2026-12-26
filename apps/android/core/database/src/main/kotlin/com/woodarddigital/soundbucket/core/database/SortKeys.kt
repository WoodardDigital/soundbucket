package com.woodarddigital.soundbucket.core.database

/**
 * The value a list sorts on, stored next to the text so a plain index serves the sort (schema 8). It is what SQLite's
 * `NOCASE` collation compares: ASCII letters folded to lower case, every other character as it is. So sorting on the key
 * gives the same order the `ORDER BY title COLLATE NOCASE` queries gave, but an index on the key can serve it.
 */
fun sortKey(text: String): String {
    if (text.none { it in 'A'..'Z' }) return text
    val out = CharArray(text.length)
    for (i in text.indices) {
        val c = text[i]
        out[i] = if (c in 'A'..'Z') c + ('a' - 'A') else c
    }
    return String(out)
}

/**
 * [sortKey] as SQL, for the migration that fills the new key columns. Built from `replace()`, which compares bytes, so
 * the result does not depend on whether the device's SQLite overrides `lower()` with a Unicode-aware version.
 */
internal fun sortKeySql(column: String): String =
    ('A'..'Z').fold("`$column`") { acc, c -> "replace($acc, '$c', '${c.lowercaseChar()}')" }
