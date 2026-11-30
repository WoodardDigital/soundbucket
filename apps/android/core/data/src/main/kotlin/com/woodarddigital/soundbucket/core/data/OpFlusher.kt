package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.HiddenEpisodesRequest
import com.woodarddigital.soundbucket.core.network.ItemsApi
import com.woodarddigital.soundbucket.core.database.dao.LikesDao
import com.woodarddigital.soundbucket.core.database.dao.OutboxDao
import com.woodarddigital.soundbucket.core.database.dao.PlaylistDao
import com.woodarddigital.soundbucket.core.database.dao.PodcastDao
import com.woodarddigital.soundbucket.core.database.entity.OutboxEntity
import com.woodarddigital.soundbucket.core.model.BulkLikeRequest
import com.woodarddigital.soundbucket.core.model.EpisodePinRequest
import com.woodarddigital.soundbucket.core.model.PlaylistAddRequest
import com.woodarddigital.soundbucket.core.model.PlaylistCreateRequest
import com.woodarddigital.soundbucket.core.model.PlaylistOrderRequest
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.MusicApi
import com.woodarddigital.soundbucket.core.network.PodcastsApi
import com.woodarddigital.soundbucket.core.network.ProgressApi
import com.woodarddigital.soundbucket.core.network.SoundBucketApi
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put

sealed interface OpFlushResult {
    /** Nothing was waiting. */
    data object Idle : OpFlushResult

    /** Every op that was due has been answered. */
    data class Sent(val count: Int) : OpFlushResult

    /** The oldest waiting op is still waiting out a retry delay. */
    data class Backoff(val untilMs: Long) : OpFlushResult

    data object Unauthorized : OpFlushResult

    /** A transient failure stopped the run (network, 429, 5xx); the op stays and the next sync retries it. */
    data class Failed(val code: String, val retryAtMs: Long) : OpFlushResult
}

/** Replays the waiting [WriteOp]s, oldest first. */
interface OpFlusher {
    suspend fun flush(): OpFlushResult
}

/**
 * Sends one op at a time in the order they were made, because a later op can depend on an earlier one (add songs to a
 * playlist created a moment before). An op that fails for a transient reason (offline, 429, 5xx, 408) stays and stops the
 * run, so nothing overtakes it. An op the server refuses for good (4xx) is dropped with every other waiting op of the same
 * playlist (they were made on top of it), the local state is put back from the server, and the reason goes to [WriteEvents].
 */
@Singleton
class RoomOpFlusher @Inject internal constructor(
    private val outbox: OutboxDao,
    private val music: MusicApi,
    private val podcastsApi: PodcastsApi,
    private val progressApi: ProgressApi,
    private val meApi: SoundBucketApi,
    private val playlists: PlaylistDao,
    private val likes: LikesDao,
    private val podcasts: PodcastDao,
    private val musicRepo: MusicRepository,
    private val podcastsRepo: PodcastsRepository,
    private val me: MeRepository,
    private val pending: PendingWrites,
    private val events: WriteEvents,
    private val time: TimeProvider,
    private val lock: OutboxLock,
    private val logger: SyncLogger,
    private val itemsApi: ItemsApi,
    private val books: BooksRepository,
) : OpFlusher {
    override suspend fun flush(): OpFlushResult {
        var sent = 0
        val touched = LinkedHashSet<String>()
        while (true) {
            val row = outbox.first(OutboxKind.OP) ?: break
            val now = time.now()
            if (row.nextAttemptAt > now) return finish(sent, touched, OpFlushResult.Backoff(row.nextAttemptAt))
            val op = decodeOp(row.payload)
            if (op == null) {
                logger.log("dropping an unreadable op row")
                outbox.deleteByIds(listOf(row.id))
                continue
            }
            try {
                run(op, row, touched)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (e.status == 401) return finish(sent, touched, OpFlushResult.Unauthorized)
                if (isTransient(e)) {
                    val delay = maxOf(Backoff.delayMs(row.attempts + 1), (e.retryAfterSec ?: 0) * 1000L)
                    outbox.markFailed(row.id, e.code, now + delay)
                    return finish(sent, touched, OpFlushResult.Failed(e.code, now + delay))
                }
                refuse(row, op, e)
                sent++
                continue
            } catch (e: Exception) {
                // An answer we cannot read is not worth repeating forever.
                logger.log("op ${op::class.simpleName} failed: $e")
                refuse(row, op, ApiException(0, "bad_response", e.message ?: "bad response"))
                sent++
                continue
            }
            if (op is WriteOp.Like || op is WriteOp.LikeMany) {
                // A liked-ids refresh that read the server before this like landed must not put the old list back.
                lock.mutex.withLock {
                    outbox.deleteByIds(listOf(row.id))
                    lock.likeWrites++
                }
            } else {
                outbox.deleteByIds(listOf(row.id))
            }
            sent++
        }
        return finish(sent, touched, if (sent == 0) OpFlushResult.Idle else OpFlushResult.Sent(sent))
    }

    private suspend fun finish(sent: Int, touched: Set<String>, result: OpFlushResult): OpFlushResult {
        // Counts, covers and orders the server settled: read them back for playlists with nothing more waiting.
        for (id in touched) {
            if (pending.hasWritesFor(id)) continue
            runCatching { musicRepo.refreshPlaylist(id, force = true) }
        }
        if (touched.isNotEmpty() && !pending.hasPlaylistWrites()) runCatching { musicRepo.refreshPlaylists(force = true) }
        return if (result is OpFlushResult.Idle && sent > 0) OpFlushResult.Sent(sent) else result
    }

    private fun isTransient(e: ApiException) =
        e.isNetwork || e.status == 0 && e.code == ApiException.NETWORK || e.status == 408 || e.status == 429 || e.status >= 500

    private suspend fun run(op: WriteOp, row: OutboxEntity, touched: MutableSet<String>) {
        when (op) {
            is WriteOp.Like -> if (op.liked) music.like(op.trackId) else music.unlike(op.trackId)
            is WriteOp.LikeMany -> op.trackIds.chunked(500).forEach { music.setLikes(BulkLikeRequest(it, op.liked)) }
            is WriteOp.PlaylistCreate -> {
                // From here on the writer leaves this row alone: edits made while it is on the wire queue their own ops.
                // Re-read it under the lock, so an edit folded in after it was first read is what gets sent.
                val sending = lock.mutex.withLock {
                    outbox.markSending(row.id)
                    outbox.getById(row.id)?.let { decodeOp(it.payload) as? WriteOp.PlaylistCreate }
                } ?: return // deleted meanwhile (a playlist that never left the phone): nothing to send
                createPlaylist(sending, row, touched)
            }
            is WriteOp.PlaylistRename -> music.patchPlaylist(op.playlistId, buildJsonObject { put("name", op.name) })
            is WriteOp.PlaylistRules -> music.patchPlaylist(
                op.playlistId,
                buildJsonObject {
                    op.name?.let { put("name", it) }
                    put("rules", StoreJson.json.encodeToJsonElement(com.woodarddigital.soundbucket.core.model.SmartRules.serializer(), op.rules))
                },
            ).also { touched += op.playlistId }
            is WriteOp.PlaylistCover -> music.patchPlaylist(
                op.playlistId,
                JsonObject(mapOf("coverAlbumId" to (op.albumId?.let(::JsonPrimitive) ?: JsonNull))),
            )
            is WriteOp.PlaylistDelete -> music.deletePlaylist(op.playlistId)
            is WriteOp.PlaylistAdd -> {
                music.addToPlaylist(
                    op.playlistId,
                    if (op.trackIds.isNotEmpty()) PlaylistAddRequest(trackIds = op.trackIds) else PlaylistAddRequest(albumId = op.albumId),
                )
                touched += op.playlistId
            }
            is WriteOp.PlaylistRemove -> {
                music.removeFromPlaylist(op.playlistId, op.trackId)
                touched += op.playlistId
            }
            is WriteOp.PlaylistOrder -> {
                music.orderPlaylist(op.playlistId, PlaylistOrderRequest(op.trackIds))
                touched += op.playlistId
            }
            is WriteOp.Follow -> if (op.follow) podcastsApi.follow(op.podcastId) else podcastsApi.unfollow(op.podcastId)
            is WriteOp.Pin -> {
                val d = podcastsApi.pinEpisode(op.episodeId, EpisodePinRequest(op.pinned))
                podcasts.setPinned(d.id, d.pinned)
            }
            is WriteOp.MusicAutoplay -> meApi.patchPreferences(buildJsonObject { put("musicAutoplay", op.enabled) })
            is WriteOp.HomeHide -> if (op.hidden) {
                itemsApi.hideHomeEpisodes(HiddenEpisodesRequest(op.episodeIds))
            } else {
                op.episodeIds.forEach { itemsApi.unhideHomeEpisode(it) }
                // The cached home was fetched without it; fetch again so it comes back.
                refreshHomeQuietly()
            }
        }
    }

    private suspend fun createPlaylist(op: WriteOp.PlaylistCreate, row: OutboxEntity, touched: MutableSet<String>) {
        val serverId = try {
            music.createPlaylist(
                PlaylistCreateRequest(
                    name = op.name,
                    trackIds = op.trackIds.takeIf { it.isNotEmpty() && op.rules == null },
                    rules = op.rules,
                ),
            ).id
        } catch (e: ApiException) {
            // A create the server committed whose answer was lost comes back as name_taken on the retry.
            if (e.code != "name_taken") throw e
            findCommittedCreate(op, row.createdAt) ?: throw e
        }
        lock.mutex.withLock {
            val now = time.now()
            playlists.remapId(op.localId, serverId, now)
            playlists.deleteAliasesBefore(now - ALIAS_KEEP_MS)
            remapPending(op.localId, serverId)
        }
        touched += serverId
    }

    /**
     * The playlist an earlier attempt of [op] created: same exact name and kind, made no earlier than the op was queued
     * (less [CLOCK_SLACK_MS] for the phone's clock), and not already the real id of another local playlist. Null when
     * there is none, so a name that was really taken is still refused.
     */
    private suspend fun findCommittedCreate(op: WriteOp.PlaylistCreate, queuedAt: Long): String? {
        val kind = if (op.rules != null) "smart" else "manual"
        val claimed = playlists.aliasedServerIds().toSet()
        val candidates = music.playlists(system = 1).playlists.filter {
            it.name == op.name && (it.kind ?: "manual") == kind && it.id !in claimed
        }
        return candidates.firstOrNull { music.playlist(it.id).createdAt >= queuedAt - CLOCK_SLACK_MS }?.id
            ?.also { logger.log("create of a playlist was already on the server; using it") }
    }

    /** Rewrites the waiting ops that name [old] to name [new], in place so their order is kept. */
    private suspend fun remapPending(old: String, new: String) {
        for (row in outbox.allOfKind(OutboxKind.OP)) {
            val op = decodeOp(row.payload) ?: continue
            val mapped = op.remapPlaylist(old, new)
            if (mapped != op) outbox.updatePayload(row.id, encodeOp(mapped))
        }
    }

    private suspend fun refreshHomeQuietly() {
        try {
            books.refreshHome(force = true)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // The undo reached the server; Home catches up on its next refresh.
        }
    }

    /** The server said no for good: undo the local change, drop what depended on it, say why. */
    private suspend fun refuse(row: OutboxEntity, op: WriteOp, e: ApiException) {
        logger.log("dropping ${op::class.simpleName} write: ${e.code}")
        outbox.deleteByIds(listOf(row.id))
        val playlistId = op.playlistId()
        if (playlistId != null) {
            val dependants = outbox.allOfKind(OutboxKind.OP).filter { decodeOp(it.payload)?.playlistId() == playlistId }.map { it.id }
            if (dependants.isNotEmpty()) outbox.deleteByIds(dependants)
        }
        events.failures.tryEmit(opFailureMessage(op, e))
        try {
            rollback(op, playlistId)
        } catch (e2: CancellationException) {
            throw e2
        } catch (_: Exception) {
            // Offline right now: the next successful pull sets things straight.
        }
    }

    private suspend fun rollback(op: WriteOp, playlistId: String?) {
        when (op) {
            is WriteOp.Like, is WriteOp.LikeMany -> replaceLikedIds(lock, likes, pending, { progressApi.likeIds() }) { it.ids }
            is WriteOp.PlaylistCreate -> playlists.delete(op.localId)
            is WriteOp.Follow -> podcastsRepo.refreshPodcast(op.podcastId, force = true)
            is WriteOp.Pin -> podcastsRepo.refreshEpisode(op.episodeId, force = true)
            is WriteOp.MusicAutoplay -> me.refresh(force = true)
            // A refused hide is no longer waiting, so the refetch drops it from the local list and the episode returns.
            is WriteOp.HomeHide -> books.refreshHome(force = true)
            else -> if (playlistId != null && !isLocalPlaylistId(playlistId)) {
                musicRepo.refreshPlaylist(playlistId, force = true)
                musicRepo.refreshPlaylists(force = true)
            }
        }
    }
}

/** How long a local-to-server playlist alias is kept (a screen or a stale write can still name the local id). */
private const val ALIAS_KEEP_MS = 30L * 24 * 60 * 60 * 1000

/** How far the phone's clock may run ahead of the server's when matching a create that was committed unheard. */
private const val CLOCK_SLACK_MS = 10L * 60 * 1000

/** The sentence for a write the server refused (the wording follows the web). */
internal fun opFailureMessage(op: WriteOp, e: ApiException): String = when (e.code) {
    "name_taken" -> NAME_TAKEN_TEXT
    "playlist_limit" -> "You have reached the playlist limit."
    "playlist_full" -> "That playlist is full."
    "likes_full" -> "Your Liked Songs list is full."
    "order_mismatch" -> "The playlist changed. Reloaded."
    "invalid_cover" -> "That album isn't available."
    "smart_playlist" -> "Smart playlists can't be edited song by song."
    "bucket_read_only" -> "This server's bucket is read-only, so episodes can't be kept on it. Streaming works."
    "forbidden" -> "You can't do that here."
    else -> when (op) {
        is WriteOp.Like, is WriteOp.LikeMany -> if (e.code == "not_found") "That song isn't available." else "Couldn't save your like. It was undone."
        is WriteOp.PlaylistCreate -> "Couldn't create the playlist."
        is WriteOp.PlaylistRename, is WriteOp.PlaylistRules -> "Couldn't save the playlist. It was put back."
        is WriteOp.PlaylistCover -> "Couldn't change the cover. It was put back."
        is WriteOp.PlaylistDelete -> "Couldn't delete the playlist."
        is WriteOp.PlaylistAdd -> "Couldn't add to the playlist."
        is WriteOp.PlaylistRemove -> "Couldn't remove the song."
        is WriteOp.PlaylistOrder -> "Couldn't save the new order."
        is WriteOp.Follow -> if (op.follow) "Couldn't subscribe. Try again." else "Couldn't unsubscribe. Try again."
        is WriteOp.Pin -> "Couldn't change that. Try again."
        is WriteOp.MusicAutoplay -> "Couldn't save the setting."
        is WriteOp.HomeHide -> if (op.hidden) "Couldn't remove that from Home. It was put back." else "Couldn't put that back on Home."
    }
}
