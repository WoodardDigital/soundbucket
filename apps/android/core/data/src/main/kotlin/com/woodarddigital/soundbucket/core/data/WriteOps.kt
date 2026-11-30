package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.OutboxDao
import com.woodarddigital.soundbucket.core.model.MAX_HIDE_BATCH
import com.woodarddigital.soundbucket.core.model.SmartRules
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * One write against its own route, queued in the outbox as `OutboxKind.OP` and replayed oldest first (a playlist you
 * create, then rename, then add songs to must reach the server in that order). The Room copy was already changed when
 * the op was queued; the op only has to make the server agree.
 *
 * A playlist made offline has a client id ([PlaylistCreate.localId], `local-...`). Ops that follow it name that id; when
 * the create succeeds the real id replaces it in Room and in every op still waiting.
 */
@Serializable
internal sealed interface WriteOp {
    @Serializable @SerialName("like")
    data class Like(val trackId: String, val liked: Boolean) : WriteOp

    @Serializable @SerialName("like_many")
    data class LikeMany(val trackIds: List<String>, val liked: Boolean) : WriteOp

    @Serializable @SerialName("pl_create")
    data class PlaylistCreate(
        val localId: String,
        val name: String,
        val trackIds: List<String> = emptyList(),
        val rules: SmartRules? = null,
    ) : WriteOp

    @Serializable @SerialName("pl_rename")
    data class PlaylistRename(val playlistId: String, val name: String) : WriteOp

    @Serializable @SerialName("pl_rules")
    data class PlaylistRules(val playlistId: String, val name: String? = null, val rules: SmartRules) : WriteOp

    @Serializable @SerialName("pl_cover")
    data class PlaylistCover(val playlistId: String, val albumId: String? = null) : WriteOp

    @Serializable @SerialName("pl_delete")
    data class PlaylistDelete(val playlistId: String) : WriteOp

    /** [trackIds] when the ids are known here, else [albumId] (the server adds the album's tracks in play order). */
    @Serializable @SerialName("pl_add")
    data class PlaylistAdd(val playlistId: String, val trackIds: List<String> = emptyList(), val albumId: String? = null) : WriteOp

    @Serializable @SerialName("pl_remove")
    data class PlaylistRemove(val playlistId: String, val trackId: String) : WriteOp

    /** The full list: the visible tracks in their new order followed by the unavailable ones. */
    @Serializable @SerialName("pl_order")
    data class PlaylistOrder(val playlistId: String, val trackIds: List<String>) : WriteOp

    @Serializable @SerialName("follow")
    data class Follow(val podcastId: String, val follow: Boolean) : WriteOp

    @Serializable @SerialName("pin")
    data class Pin(val episodeId: String, val pinned: Boolean) : WriteOp

    @Serializable @SerialName("pref_autoplay")
    data class MusicAutoplay(val enabled: Boolean) : WriteOp

    /** Takes episodes off Home ([hidden]) or puts them back; at most [MAX_HIDE_BATCH] ids. */
    @Serializable @SerialName("home_hide")
    data class HomeHide(val episodeIds: List<String>, val hidden: Boolean) : WriteOp
}

/** The playlist an op edits, or null when it is not a playlist op. */
internal fun WriteOp.playlistId(): String? = when (this) {
    is WriteOp.PlaylistCreate -> localId
    is WriteOp.PlaylistRename -> playlistId
    is WriteOp.PlaylistRules -> playlistId
    is WriteOp.PlaylistCover -> playlistId
    is WriteOp.PlaylistDelete -> playlistId
    is WriteOp.PlaylistAdd -> playlistId
    is WriteOp.PlaylistRemove -> playlistId
    is WriteOp.PlaylistOrder -> playlistId
    else -> null
}

/** The same op with the playlist id [old] replaced by [new]. */
internal fun WriteOp.remapPlaylist(old: String, new: String): WriteOp = when (this) {
    is WriteOp.PlaylistRename -> if (playlistId == old) copy(playlistId = new) else this
    is WriteOp.PlaylistRules -> if (playlistId == old) copy(playlistId = new) else this
    is WriteOp.PlaylistCover -> if (playlistId == old) copy(playlistId = new) else this
    is WriteOp.PlaylistDelete -> if (playlistId == old) copy(playlistId = new) else this
    is WriteOp.PlaylistAdd -> if (playlistId == old) copy(playlistId = new) else this
    is WriteOp.PlaylistRemove -> if (playlistId == old) copy(playlistId = new) else this
    is WriteOp.PlaylistOrder -> if (playlistId == old) copy(playlistId = new) else this
    else -> this
}

/**
 * Ops that replace an earlier unsent op of the same meaning share a key, so only the last wish is sent: like then unlike
 * of one song sends the unlike, two reorders send the last list. Everything else is its own row.
 */
internal fun WriteOp.dedupeKey(): String? = when (this) {
    is WriteOp.Like -> "op:like:$trackId"
    is WriteOp.PlaylistOrder -> "op:order:$playlistId"
    is WriteOp.PlaylistCover -> "op:cover:$playlistId"
    is WriteOp.Follow -> "op:follow:$podcastId"
    is WriteOp.Pin -> "op:pin:$episodeId"
    is WriteOp.MusicAutoplay -> "op:pref:autoplay"
    // Hide then undo of one episode sends only the last wish; a batch (Clear) is its own row.
    is WriteOp.HomeHide -> episodeIds.singleOrNull()?.let { "op:homehide:$it" }
    else -> null
}

internal fun encodeOp(op: WriteOp): String = StoreJson.json.encodeToString(WriteOp.serializer(), op)

internal fun decodeOp(payload: String): WriteOp? =
    runCatching { StoreJson.json.decodeFromString(WriteOp.serializer(), payload) }.getOrNull()

/**
 * What the outbox still holds, for the code that must not pull over unsent edits (playlist refreshes) and for the likes
 * list, which the server's ids replace but unsent likes must survive.
 */
@Singleton
class PendingWrites @Inject internal constructor(private val outbox: OutboxDao) {
    internal suspend fun ops(): List<Pair<Long, WriteOp>> =
        outbox.allOfKind(OutboxKind.OP).mapNotNull { row -> decodeOp(row.payload)?.let { row.id to it } }

    /** True while any playlist edit (a create, a rename, an add, ...) is waiting to be sent. */
    suspend fun hasPlaylistWrites(): Boolean = ops().any { it.second.playlistId() != null }

    suspend fun hasWritesFor(playlistId: String): Boolean = ops().any { it.second.playlistId() == playlistId }

    /**
     * The server's liked ids (newest first) with the unsent like and unlike ops applied on top, in the order they were made.
     * A liked id that is not there yet goes to the front, as a fresh like would.
     */
    suspend fun reconcileLikes(serverIdsNewestFirst: List<String>): List<String> {
        val pending = ops().map { it.second }
        if (pending.none { it is WriteOp.Like || it is WriteOp.LikeMany }) return serverIdsNewestFirst
        val ids = LinkedHashSet(serverIdsNewestFirst)
        fun like(id: String) {
            if (id !in ids) {
                val rest = ids.toList()
                ids.clear()
                ids.add(id)
                ids.addAll(rest)
            }
        }
        for (op in pending) when (op) {
            is WriteOp.Like -> if (op.liked) like(op.trackId) else ids.remove(op.trackId)
            is WriteOp.LikeMany -> if (op.liked) op.trackIds.asReversed().forEach(::like) else ids.removeAll(op.trackIds.toSet())
            else -> Unit
        }
        return ids.toList()
    }
}

/** Where a failed write is reported to the person: the screens show these as a snackbar. */
@Singleton
class WriteEvents @Inject constructor() {
    val failures = kotlinx.coroutines.flow.MutableSharedFlow<String>(extraBufferCapacity = 16)
}
