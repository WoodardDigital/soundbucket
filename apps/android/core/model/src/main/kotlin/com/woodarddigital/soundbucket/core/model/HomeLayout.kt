package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.nullable
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

// Customizable Home: the per-account layout, pins and the resolved rows of `GET /api/home`. Hand-written from
// packages/api/src/home.ts and docs/API.md. The server validates the layout strictly (unknown keys are a 400
// `invalid_layout`), so what is written here must carry exactly the keys the API names and no others.

const val HOME_MAX_ROWS = 20
const val HOME_MAX_PINS = 30
const val HOME_MAX_LIMIT = 30
const val HOME_MAX_TITLE = 60
const val HOME_MAX_ROW_ID = 40

/** The row kinds the server knows, with the title and item count each has when the member sets none. */
object HomeKinds {
    const val SHORTCUTS = "shortcuts"
    const val CONTINUE = "continue"
    const val CONTINUE_BOOKS = "continue_books"
    const val CONTINUE_PODCASTS = "continue_podcasts"
    const val NEW_EPISODES = "new_episodes"
    const val RECENTLY_ADDED = "recently_added"
    const val PINNED = "pinned"

    /** In the order the "Add row" picker offers them. */
    val all: List<String> = listOf(PINNED, CONTINUE, CONTINUE_BOOKS, CONTINUE_PODCASTS, NEW_EPISODES, RECENTLY_ADDED, SHORTCUTS)

    fun defaultTitle(kind: String): String = when (kind) {
        SHORTCUTS -> "Jump back in"
        CONTINUE -> "Continue listening"
        CONTINUE_BOOKS -> "Continue books"
        CONTINUE_PODCASTS -> "Continue podcasts"
        NEW_EPISODES -> "New episodes"
        RECENTLY_ADDED -> "Recently added"
        PINNED -> "Pinned"
        else -> kind
    }

    /** What the picker calls a kind. */
    fun label(kind: String): String = when (kind) {
        SHORTCUTS -> "Jump back in tiles"
        CONTINUE -> "Continue listening (books and episodes)"
        CONTINUE_BOOKS -> "Continue books"
        CONTINUE_PODCASTS -> "Continue podcasts"
        NEW_EPISODES -> "New episodes"
        RECENTLY_ADDED -> "Recently added"
        PINNED -> "Pinned row (your picks)"
        else -> kind
    }

    /** Items shown when `limit` is unset; null for a pinned row (all of its pins) and for kinds this app does not know. */
    fun defaultLimit(kind: String): Int? = when (kind) {
        SHORTCUTS -> 8
        CONTINUE -> 12
        CONTINUE_BOOKS -> 6
        CONTINUE_PODCASTS -> 6
        NEW_EPISODES -> 10
        RECENTLY_ADDED -> 20
        else -> null
    }
}

/** The fixed screens a pin can open (`View` in the API), in the order the picker lists them. */
enum class HomeView(val wire: String, val title: String) {
    BOOKS("books", "Books"),
    BOOKS_IN_PROGRESS("books_in_progress", "Books in progress"),
    BOOKS_FINISHED("books_finished", "Finished books"),
    PODCASTS("podcasts", "Podcasts"),
    PODCASTS_LATEST("podcasts_latest", "Latest episodes"),
    MUSIC_ALBUMS("music_albums", "Albums"),
    MUSIC_ARTISTS("music_artists", "Artists"),
    MUSIC_PLAYLISTS("music_playlists", "Playlists"),
    REQUESTS("requests", "Requests"),
    ;

    companion object {
        fun fromWire(value: String?): HomeView? = entries.firstOrNull { it.wire == value }
    }
}

/**
 * One thing pinned to a Home row. On the wire it is `{type, id}` (book, podcast, album, artist, playlist, library,
 * genre), `{type: "liked"}` or `{type: "view", view}`, with no other key. Kept flat so a pin of a type a newer server
 * adds survives a read and write.
 */
@Serializable(with = PinSerializer::class)
data class Pin(val type: String, val id: String? = null, val view: String? = null) {
    /** Two pins with the same key are the same thing (`liked`, `view:<v>`, `<type>:<id>`). */
    val key: String
        get() = when (type) {
            "liked" -> "liked"
            "view" -> "view:$view"
            else -> "$type:$id"
        }

    companion object {
        fun liked() = Pin("liked")
        fun view(view: HomeView) = Pin("view", view = view.wire)
        fun of(type: String, id: String) = Pin(type, id = id)
        fun book(id: String) = of("book", id)
        fun podcast(id: String) = of("podcast", id)
        fun album(id: String) = of("album", id)
        fun artist(id: String) = of("artist", id)
        fun playlist(id: String) = of("playlist", id)
        fun library(id: String) = of("library", id)
        fun genre(id: String) = of("genre", id)
    }
}

object PinSerializer : KSerializer<Pin> {
    private val delegate = JsonObject.serializer()
    override val descriptor: SerialDescriptor = delegate.descriptor

    override fun serialize(encoder: Encoder, value: Pin) {
        encoder.encodeSerializableValue(
            delegate,
            buildJsonObject {
                put("type", value.type)
                when (value.type) {
                    "liked" -> Unit
                    "view" -> put("view", value.view ?: throw SerializationException("a view pin needs a view"))
                    else -> put("id", value.id ?: throw SerializationException("a ${value.type} pin needs an id"))
                }
            },
        )
    }

    override fun deserialize(decoder: Decoder): Pin {
        val obj = decoder.decodeSerializableValue(delegate)
        val type = obj["type"]?.jsonPrimitive?.contentOrNull ?: throw SerializationException("a pin needs a type")
        return Pin(type, obj["id"]?.jsonPrimitive?.contentOrNull, obj["view"]?.jsonPrimitive?.contentOrNull)
    }
}

/** Reads a list element by element, dropping the ones that do not decode (a newer server's shapes must not break Home). */
internal open class LenientListSerializer<T : Any>(private val element: KSerializer<T>) : KSerializer<List<T>> {
    private val delegate = ListSerializer(element)
    override val descriptor: SerialDescriptor = delegate.descriptor

    override fun deserialize(decoder: Decoder): List<T> {
        val jsonDecoder = decoder as? JsonDecoder ?: return delegate.deserialize(decoder)
        val array = jsonDecoder.decodeJsonElement() as? JsonArray ?: return emptyList()
        return array.mapNotNull { runCatching { jsonDecoder.json.decodeFromJsonElement(element, it) }.getOrNull() }
    }

    override fun serialize(encoder: Encoder, value: List<T>) = delegate.serialize(encoder, value)
}

internal object LenientPinList : KSerializer<List<Pin>> by LenientListSerializer(Pin.serializer())

/**
 * One row of the member's layout. Only [id] and [kind] are always sent; [title], [hidden], [limit] and [pins] are left
 * out when unset (with `explicitNulls = false`), and [pins] only belongs to a pinned row.
 */
@Serializable
data class HomeRow(
    val id: String,
    val kind: String,
    val title: String? = null,
    val hidden: Boolean? = null,
    val limit: Int? = null,
    @Serializable(with = LenientPinList::class)
    val pins: List<Pin>? = null,
)

@Serializable
data class HomeLayout(val version: Int = 1, val rows: List<HomeRow> = emptyList()) {
    companion object {
        /** What Home shows before the member customizes it. */
        fun default() = HomeLayout(
            1,
            listOf(
                HomeRow("shortcuts", HomeKinds.SHORTCUTS),
                HomeRow("continue", HomeKinds.CONTINUE),
                HomeRow("new_episodes", HomeKinds.NEW_EPISODES),
                HomeRow("recently_added", HomeKinds.RECENTLY_ADDED),
            ),
        )
    }
}

/** `GET`, `PUT` and the pin routes of `/api/home/layout` answer with this. */
@Serializable
data class HomeLayoutResponse(
    val layout: HomeLayout,
    val isDefault: Boolean = false,
    val updatedAt: Long? = null,
)

/** `PUT /api/home/layout`. */
@Serializable
data class HomeLayoutPut(val layout: HomeLayout)

/** `POST` and `DELETE /api/home/pins`. Without [rowId] the server picks the first pinned row (or all of them). */
@Serializable
data class HomePinRequest(val pin: Pin, val rowId: String? = null)

/** A card's progress: `position` and `duration` are milliseconds (the same numbers as `positionMs` and `durationMs`). */
@Serializable
data class HomeCardProgress(
    val position: Long = 0,
    val duration: Long = 0,
    val isFinished: Boolean = false,
    val updatedAt: Long = 0,
    val positionMs: Long? = null,
    val durationMs: Long? = null,
    /** A sermon card's progress says `played` where books say `isFinished`. */
    val played: Boolean = false,
) {
    /** Finished or played. */
    val done: Boolean get() = isFinished || played
    val positionMsOrZero: Long get() = positionMs ?: position
    val durationMsOrZero: Long get() = durationMs ?: duration
}

/**
 * One card of a resolved row: the existing summary of that thing plus `type`. Lenient: unknown keys are ignored and
 * everything this app does not need is optional.
 */
@Serializable
data class HomeCard(
    val type: String,
    val id: String? = null,
    val view: String? = null,
    val title: String = "",
    val subtitle: String? = null,
    val coverHash: String? = null,
    /** The id to put in `/api/items/<coverId>/cover`. */
    val coverId: String? = null,
    /** A playlist's cover album. */
    val coverAlbumId: String? = null,
    /** A library card's kind (`book`, `music`, `podcast`). */
    val kind: String? = null,
    /** An episode's show. */
    val podcastId: String? = null,
    val podcastTitle: String? = null,
    val durationMs: Long? = null,
    /** An episode's publish time and library. */
    val pubDate: Long? = null,
    val libraryId: String? = null,
    val progress: HomeCardProgress? = null,
) {
    /** What the card is, for matching it with a pin. */
    val pinKey: String?
        get() = when {
            type == "liked" -> "liked"
            type == "view" -> view?.let { "view:$it" }
            type == "episode" || id == null -> null
            else -> "$type:$id"
        }
}

internal object LenientCardList : KSerializer<List<HomeCard>> by LenientListSerializer(HomeCard.serializer())

/** One row of `rows` in `GET /api/home`: the layout row with its title resolved and its cards already limited. */
@Serializable
data class HomeResolvedRow(
    val id: String,
    val kind: String,
    val title: String = "",
    @Serializable(with = LenientCardList::class)
    val items: List<HomeCard> = emptyList(),
)

internal object LenientRowList : KSerializer<List<HomeResolvedRow>> by LenientListSerializer(HomeResolvedRow.serializer())

/** `rows` of `GET /api/home`: null when the key is absent or null, otherwise the rows that decode. */
object HomeRowsSerializer : KSerializer<List<HomeResolvedRow>?> by LenientRowList.nullable
