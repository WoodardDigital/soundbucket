package com.woodarddigital.soundbucket.nfc

import com.woodarddigital.soundbucket.core.player.RepeatChoice

/** What a play tag can start. The wire name is the second part of the link. */
enum class TagKind(val wire: String) {
    Track("track"), Album("album"), Playlist("playlist"), Book("book"), Sermon("sermon"), Episode("episode");

    companion object {
        fun of(wire: String): TagKind? = entries.firstOrNull { it.wire == wire }
    }
}

/** Which options a kind of tag has. Books, sermons and episodes have none: they resume from the saved position. */
object TagOptions {
    /** The repeat modes a tag of this kind can hold, empty when it has no repeat option. A song is on repeat or not. */
    fun repeatChoices(kind: TagKind): List<RepeatChoice> = when (kind) {
        TagKind.Track -> listOf(RepeatChoice.Off, RepeatChoice.One)
        TagKind.Album, TagKind.Playlist -> RepeatChoice.entries
        else -> emptyList()
    }

    fun hasShuffle(kind: TagKind): Boolean = kind == TagKind.Album || kind == TagKind.Playlist

    fun hasOptions(kind: TagKind): Boolean = repeatChoices(kind).isNotEmpty() || hasShuffle(kind)
}

/**
 * The link a play tag holds: `soundbucket://play/<kind>/<id>?repeat=<all|one>&shuffle`. A parameter that does not apply to
 * the kind, or is its default (repeat off, shuffle off), is left out so the link stays short enough for a small tag.
 * `shuffle=1` and `shuffle=0` are read too. A link with any other parameter, or with an option its kind does not have, is
 * refused when read. The tag holds an id only: no server name, nothing private.
 */
data class PlayLink(
    val kind: TagKind,
    val id: String,
    val repeat: RepeatChoice = RepeatChoice.Off,
    val shuffle: Boolean = false,
) {
    /** The same link with the options this kind has: others are dropped. A song's repeat is off or one. */
    fun normalized(): PlayLink = copy(
        repeat = repeat.takeIf { it in TagOptions.repeatChoices(kind) } ?: RepeatChoice.Off,
        shuffle = shuffle && TagOptions.hasShuffle(kind),
    )

    fun toUri(): String {
        val n = normalized()
        val params = buildList {
            if (n.repeat != RepeatChoice.Off) add("repeat=${n.repeat.wire}")
            if (n.shuffle) add("shuffle")
        }
        return PREFIX + n.kind.wire + "/" + n.id + if (params.isEmpty()) "" else params.joinToString("&", prefix = "?")
    }

    companion object {
        const val PREFIX = "soundbucket://play/"

        /** The longest id read. Server ids are 36 characters (a UUID); anything longer is not one of ours. */
        const val MAX_ID = 64

        private val ID = Regex("[A-Za-z0-9_-]{1,$MAX_ID}")

        fun validId(id: String): Boolean = ID.matches(id)

        /** Reads a tag's link. Null for anything that is not exactly a play link: an unknown kind, a bad id, a bad option. */
        fun parse(uri: String?): PlayLink? {
            if (uri == null || !uri.regionMatches(0, PREFIX, 0, PREFIX.length, ignoreCase = true)) return null
            val rest = uri.substring(PREFIX.length)
            if ('#' in rest) return null
            val path = rest.substringBefore('?')
            val query = if ('?' in rest) rest.substringAfter('?') else ""
            val parts = path.split('/')
            if (parts.size != 2) return null
            val kind = TagKind.of(parts[0]) ?: return null
            val id = parts[1].takeIf(::validId) ?: return null
            var repeat: RepeatChoice? = null
            var shuffle: Boolean? = null
            for (pair in query.split('&')) {
                if (pair.isEmpty()) continue
                val key = pair.substringBefore('=')
                val value = if ('=' in pair) pair.substringAfter('=') else null
                when (key) {
                    "repeat" -> {
                        if (repeat != null) return null
                        repeat = RepeatChoice.entries.firstOrNull { it.wire == value } ?: return null
                    }
                    "shuffle" -> {
                        if (shuffle != null) return null
                        shuffle = when (value) { null, "1" -> true; "0" -> false; else -> return null }
                    }
                    else -> return null
                }
            }
            // An option this kind does not have (a song's shuffle or "repeat all", a book's anything) is not one of ours.
            if (repeat != null && repeat !in TagOptions.repeatChoices(kind)) return null
            if (shuffle != null && !TagOptions.hasShuffle(kind)) return null
            return PlayLink(kind, id, repeat ?: RepeatChoice.Off, shuffle ?: false).normalized()
        }
    }
}
