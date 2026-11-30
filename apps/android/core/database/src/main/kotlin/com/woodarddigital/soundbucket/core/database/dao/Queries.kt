package com.woodarddigital.soundbucket.core.database.dao

/**
 * Turns a user's search text into a `LIKE` pattern (`%text%`) for queries written with `ESCAPE '\'`, or null when the
 * text is blank (which the queries read as "no text filter").
 */
fun likePattern(query: String?): String? {
    val q = query?.trim().orEmpty()
    if (q.isEmpty()) return null
    val escaped = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return "%$escaped%"
}

enum class BookSort(internal val key: String, val defaultDescending: Boolean) {
    ADDED("added", true),
    TITLE("title", false),
    AUTHOR("author", false),
    /** Most recently listened first (by progress `clientUpdatedAt`); books without progress come last. */
    PROGRESS("progress", true),
}

enum class BookStatus(internal val key: String) {
    ALL("all"),
    IN_PROGRESS("inprogress"),
    NOT_STARTED("notstarted"),
    FINISHED("finished"),
    /** Local only: books with a complete download. */
    DOWNLOADED("downloaded"),
}

enum class AlbumSort(internal val key: String, val defaultDescending: Boolean) {
    ADDED("added", true),
    TITLE("title", false),
    ARTIST("artist", false),
    YEAR("year", true),
}

enum class TrackSort(internal val key: String, val defaultDescending: Boolean) {
    TITLE("title", false),
    ARTIST("artist", false),
    ALBUM("album", false),
    ADDED("added", true),
}

/** Sorts for the liked list. [LIKED] with `descending = true` is newest like first. */
enum class LikedSort(internal val key: String, val defaultDescending: Boolean) {
    LIKED("liked", true),
    TITLE("title", false),
    ARTIST("artist", false),
    ALBUM("album", false),
}
