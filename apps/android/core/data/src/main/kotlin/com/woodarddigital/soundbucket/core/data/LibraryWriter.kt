package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.EntityJson
import com.woodarddigital.soundbucket.core.database.dao.AlbumDao
import com.woodarddigital.soundbucket.core.database.dao.LikesDao
import com.woodarddigital.soundbucket.core.database.dao.OutboxDao
import com.woodarddigital.soundbucket.core.database.dao.PlaylistDao
import com.woodarddigital.soundbucket.core.database.dao.PodcastDao
import com.woodarddigital.soundbucket.core.database.dao.SyncStateDao
import com.woodarddigital.soundbucket.core.database.dao.TrackDao
import com.woodarddigital.soundbucket.core.database.entity.OutboxEntity
import com.woodarddigital.soundbucket.core.database.entity.PlaylistEntity
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.MeResponse
import com.woodarddigital.soundbucket.core.model.SmartRules
import java.util.UUID
import com.woodarddigital.soundbucket.core.model.MAX_HIDE_BATCH
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.encodeToJsonElement

/** The answer to a write the phone accepted on the spot ([Ok]) or refused before queueing it ([Rejected], with the words to show). */
sealed interface WriteResult {
    data class Ok(val id: String? = null) : WriteResult
    data class Rejected(val message: String) : WriteResult
}

const val NAME_TAKEN_TEXT = "You already have a playlist with that name."
const val NAME_EMPTY_TEXT = "Give the playlist a name."

/** A playlist name as the server stores it: trimmed, 1 to 100 characters. */
fun cleanPlaylistName(raw: String): String = raw.trim().take(100)

/** Id prefix of a playlist that exists only on this phone until its create reaches the server. */
const val LOCAL_PLAYLIST_PREFIX = "local-"

fun isLocalPlaylistId(id: String): Boolean = id.startsWith(LOCAL_PLAYLIST_PREFIX)

/**
 * The write side of the music and podcast screens. Every call changes Room first (the screen updates at once, offline
 * too), queues one ordered write in the outbox and asks for a sync. When the server refuses it for good, the sync
 * undoes the local change and the reason arrives on [failures].
 */
interface LibraryWriter {
    /** Sentences for writes the server refused after the phone had accepted them; the shell shows them as a snackbar. */
    val failures: SharedFlow<String>

    /** Likes (or unlikes) every id. One id is one `PUT/DELETE /api/tracks/:id/like`, several are one `POST /api/likes`. */
    suspend fun setLiked(trackIds: List<String>, liked: Boolean): WriteResult

    /** Makes a manual playlist, from [trackIds] or the tracks of [albumId] (when cached). Returns its (local) id. */
    suspend fun createPlaylist(name: String, trackIds: List<String> = emptyList(), albumId: String? = null): WriteResult
    suspend fun createSmartPlaylist(name: String, rules: SmartRules): WriteResult
    suspend fun renamePlaylist(id: String, name: String): WriteResult
    suspend fun deletePlaylist(id: String): WriteResult

    /** Appends [trackIds] (or the tracks of [albumId]); ones already there are skipped. */
    suspend fun addToPlaylist(id: String, trackIds: List<String> = emptyList(), albumId: String? = null): WriteResult
    suspend fun removeFromPlaylist(id: String, trackId: String): WriteResult

    /** [visibleOrder] is the visible tracks in their new order; unavailable entries are appended by the writer. */
    suspend fun reorderPlaylist(id: String, visibleOrder: List<String>): WriteResult

    /** Sets the cover to [album]'s art, or clears it with null. */
    suspend fun setPlaylistCover(id: String, album: AlbumSummary?): WriteResult
    suspend fun updateSmartPlaylist(id: String, name: String, rules: SmartRules): WriteResult

    suspend fun setFollowed(podcastId: String, followed: Boolean): WriteResult
    suspend fun setEpisodePinned(episodeId: String, pinned: Boolean): WriteResult
    suspend fun setMusicAutoplay(enabled: Boolean): WriteResult

    /** Takes podcast episodes off Home's Continue listening and New episodes ([hidden]), or puts them back (Undo). */
    suspend fun setHomeEpisodesHidden(episodeIds: List<String>, hidden: Boolean): WriteResult
}

@Singleton
class RoomLibraryWriter @Inject internal constructor(
    private val outbox: OutboxDao,
    private val likes: LikesDao,
    private val playlists: PlaylistDao,
    private val tracks: TrackDao,
    private val albums: AlbumDao,
    private val podcasts: PodcastDao,
    private val syncState: SyncStateDao,
    private val time: TimeProvider,
    private val trigger: SyncTrigger,
    private val lock: OutboxLock,
    private val events: WriteEvents,
) : LibraryWriter {
    override val failures: SharedFlow<String> get() = events.failures

    // --- likes ---

    override suspend fun setLiked(trackIds: List<String>, liked: Boolean): WriteResult {
        val ids = trackIds.distinct()
        if (ids.isEmpty()) return WriteResult.Ok()
        lock.mutex.withLock {
            if (liked) likes.like(ids) else likes.unlike(ids)
            queue(if (ids.size == 1) WriteOp.Like(ids[0], liked) else WriteOp.LikeMany(ids, liked))
        }
        trigger.request()
        return WriteResult.Ok()
    }

    // --- playlists ---

    override suspend fun createPlaylist(name: String, trackIds: List<String>, albumId: String?): WriteResult {
        val clean = cleanPlaylistName(name)
        nameProblem(clean, exceptId = null)?.let { return WriteResult.Rejected(it) }
        val ids = (trackIds + albumId?.let { tracks.getByAlbum(it).map { t -> t.id } }.orEmpty()).distinct().take(MAX_ADD)
        val localId = LOCAL_PLAYLIST_PREFIX + UUID.randomUUID()
        lock.mutex.withLock {
            val now = time.now()
            playlists.upsertPlaylist(
                PlaylistEntity(
                    id = localId, name = clean, trackCount = ids.size, durationMs = 0, updatedAt = now, kind = "manual",
                    createdAt = now, unavailableCount = 0, unavailableIdsJson = EntityJson.strings(emptyList()),
                ),
            )
            playlists.replaceTracks(localId, ids)
            recount(localId)
            // An album that is not cached has no ids here: the server adds it in the add op that follows the create.
            queue(WriteOp.PlaylistCreate(localId, clean, ids))
            if (albumId != null && ids.isEmpty()) queue(WriteOp.PlaylistAdd(localId, albumId = albumId))
        }
        trigger.request()
        return WriteResult.Ok(localId)
    }

    override suspend fun createSmartPlaylist(name: String, rules: SmartRules): WriteResult {
        val clean = cleanPlaylistName(name)
        nameProblem(clean, exceptId = null)?.let { return WriteResult.Rejected(it) }
        val localId = LOCAL_PLAYLIST_PREFIX + UUID.randomUUID()
        lock.mutex.withLock {
            val now = time.now()
            playlists.upsertPlaylist(
                PlaylistEntity(
                    id = localId, name = clean, trackCount = 0, durationMs = 0, updatedAt = now, kind = "smart", createdAt = now,
                    unavailableCount = 0, unavailableIdsJson = EntityJson.strings(emptyList()), rulesJson = rulesJson(rules),
                ),
            )
            queue(WriteOp.PlaylistCreate(localId, clean, rules = rules))
        }
        trigger.request()
        return WriteResult.Ok(localId)
    }

    override suspend fun renamePlaylist(id: String, name: String): WriteResult {
        val clean = cleanPlaylistName(name)
        val pid = lock.mutex.withLock {
            val pid = playlists.resolve(id)
            nameProblem(clean, exceptId = pid)?.let { return WriteResult.Rejected(it) }
            playlists.rename(pid, clean, time.now())
            if (!foldIntoCreate(pid) { it.copy(name = clean) }) queue(WriteOp.PlaylistRename(pid, clean))
            pid
        }
        trigger.request()
        return WriteResult.Ok(pid)
    }

    override suspend fun deletePlaylist(id: String): WriteResult {
        val pid = lock.mutex.withLock {
            val pid = playlists.resolve(id)
            val pending = outbox.allOfKind(OutboxKind.OP)
            val create = if (isLocalPlaylistId(pid)) pending.firstOrNull { (decodeOp(it.payload) as? WriteOp.PlaylistCreate)?.localId == pid } else null
            // A create that went out (or is going out right now) may exist on the server: keep it and delete what it made
            // once its id is known. One that never left the phone is dropped with everything waiting for it.
            val createSent = create != null && create.mayHaveReachedServer()
            val moot = pending.filter { decodeOp(it.payload)?.playlistId() == pid && !(createSent && it.id == create?.id) }.map { it.id }
            if (moot.isNotEmpty()) outbox.deleteByIds(moot)
            playlists.delete(pid)
            if (!isLocalPlaylistId(pid) || createSent) queue(WriteOp.PlaylistDelete(pid))
            pid
        }
        trigger.request()
        return WriteResult.Ok(pid)
    }

    override suspend fun addToPlaylist(id: String, trackIds: List<String>, albumId: String?): WriteResult {
        val fromAlbum = albumId?.let { tracks.getByAlbum(it).map { t -> t.id } }.orEmpty()
        val ids = (trackIds + fromAlbum).distinct().take(MAX_ADD)
        if (ids.isEmpty() && albumId == null) return WriteResult.Ok(id)
        val pid = lock.mutex.withLock {
            val pid = playlists.resolve(id)
            if (ids.isNotEmpty()) {
                playlists.appendTracks(pid, ids)
                recount(pid)
            }
            // The album was not cached: no optimistic rows, the server adds it by id.
            queue(if (ids.isNotEmpty()) WriteOp.PlaylistAdd(pid, ids) else WriteOp.PlaylistAdd(pid, albumId = albumId))
            pid
        }
        trigger.request()
        return WriteResult.Ok(pid)
    }

    override suspend fun removeFromPlaylist(id: String, trackId: String): WriteResult {
        val pid = lock.mutex.withLock {
            val pid = playlists.resolve(id)
            playlists.removeTrack(pid, trackId)
            recount(pid)
            queue(WriteOp.PlaylistRemove(pid, trackId))
            pid
        }
        trigger.request()
        return WriteResult.Ok(pid)
    }

    override suspend fun reorderPlaylist(id: String, visibleOrder: List<String>): WriteResult {
        val pid = lock.mutex.withLock {
            val pid = playlists.resolve(id)
            val row = playlists.getById(pid)
            val unavailable = EntityJson.decodeStrings(row?.unavailableIdsJson)
            playlists.replaceTracks(pid, visibleOrder)
            queue(WriteOp.PlaylistOrder(pid, visibleOrder + unavailable.filterNot { it in visibleOrder }))
            pid
        }
        trigger.request()
        return WriteResult.Ok(pid)
    }

    override suspend fun setPlaylistCover(id: String, album: AlbumSummary?): WriteResult {
        val pid = lock.mutex.withLock {
            val pid = playlists.resolve(id)
            // A cover picked from a search may be an album that was never cached; a cached one keeps its own row.
            val known = album?.let { albums.getById(it.id) }
            if (album != null && known == null) albums.upsertSummaries(listOf(album.toRow()))
            playlists.setCover(pid, album?.id, known?.coverHash ?: album?.coverHash, time.now())
            queue(WriteOp.PlaylistCover(pid, album?.id))
            pid
        }
        trigger.request()
        return WriteResult.Ok(pid)
    }

    override suspend fun updateSmartPlaylist(id: String, name: String, rules: SmartRules): WriteResult {
        val clean = cleanPlaylistName(name)
        val pid = lock.mutex.withLock {
            val pid = playlists.resolve(id)
            nameProblem(clean, exceptId = pid)?.let { return WriteResult.Rejected(it) }
            playlists.rename(pid, clean, time.now())
            playlists.setRules(pid, rulesJson(rules), time.now())
            if (!foldIntoCreate(pid) { it.copy(name = clean, rules = rules) }) queue(WriteOp.PlaylistRules(pid, clean, rules))
            pid
        }
        trigger.request()
        return WriteResult.Ok(pid)
    }

    // --- podcasts and preferences ---

    override suspend fun setFollowed(podcastId: String, followed: Boolean): WriteResult {
        lock.mutex.withLock {
            podcasts.setFollowed(podcastId, followed)
            queue(WriteOp.Follow(podcastId, followed))
        }
        trigger.request()
        return WriteResult.Ok(podcastId)
    }

    override suspend fun setEpisodePinned(episodeId: String, pinned: Boolean): WriteResult {
        lock.mutex.withLock {
            podcasts.setPinned(episodeId, pinned)
            queue(WriteOp.Pin(episodeId, pinned))
        }
        trigger.request()
        return WriteResult.Ok(episodeId)
    }

    override suspend fun setMusicAutoplay(enabled: Boolean): WriteResult {
        lock.mutex.withLock {
            val json = syncState.get(MeKeys.ME)
            val me = json?.let { runCatching { StoreJson.json.decodeFromString(MeResponse.serializer(), it) }.getOrNull() }
            if (me != null) {
                val prefs = (me.preferences ?: com.woodarddigital.soundbucket.core.model.UserPreferences()).copy(musicAutoplay = enabled)
                syncState.set(MeKeys.ME, StoreJson.json.encodeToString(MeResponse.serializer(), me.copy(preferences = prefs)))
            }
            queue(WriteOp.MusicAutoplay(enabled))
        }
        trigger.request()
        return WriteResult.Ok()
    }

    // --- helpers ---

    override suspend fun setHomeEpisodesHidden(episodeIds: List<String>, hidden: Boolean): WriteResult {
        val ids = episodeIds.distinct()
        if (ids.isEmpty()) return WriteResult.Ok()
        lock.mutex.withLock {
            val now = HomeHidden.get(syncState)
            HomeHidden.set(syncState, if (hidden) now + ids else now - ids.toSet())
            if (hidden) {
                ids.chunked(MAX_HIDE_BATCH).forEach { queue(WriteOp.HomeHide(it, true)) }
            } else {
                // The server takes one id per undo; one op each also lets a hide then undo of one episode collapse.
                ids.forEach { queue(WriteOp.HomeHide(listOf(it), false)) }
            }
        }
        trigger.request()
        return WriteResult.Ok()
    }

    private suspend fun queue(op: WriteOp) {
        outbox.enqueue(OutboxEntity(kind = OutboxKind.OP, payload = encodeOp(op), createdAt = time.now(), dedupeKey = op.dedupeKey()))
    }

    /**
     * A playlist that has not reached the server yet is changed in its create op instead of with a second request, so
     * a name that was taken is refused once and nothing half-applied reaches the server. False when there is no
     * waiting create for [id], or when that create went out already (it may be on the wire right now, or the server may
     * have committed it without the phone hearing back): then the server has the old payload, so the change must travel
     * as its own op, against the local id that the remap points at the real one.
     */
    private suspend fun foldIntoCreate(id: String, change: (WriteOp.PlaylistCreate) -> WriteOp.PlaylistCreate): Boolean {
        if (!isLocalPlaylistId(id)) return false
        val row = outbox.allOfKind(OutboxKind.OP).firstOrNull { (decodeOp(it.payload) as? WriteOp.PlaylistCreate)?.localId == id } ?: return false
        if (row.mayHaveReachedServer()) return false
        val create = decodeOp(row.payload) as WriteOp.PlaylistCreate
        outbox.updatePayload(row.id, encodeOp(change(create)))
        return true
    }

    /** True once the row's request went out: it is being sent now, or an earlier attempt failed without a clear answer. */
    private fun OutboxEntity.mayHaveReachedServer(): Boolean = attempts > 0 || lastError != null

    private suspend fun nameProblem(clean: String, exceptId: String?): String? {
        if (clean.isEmpty()) return NAME_EMPTY_TEXT
        val taken = playlists.getAllManualNames(exceptId ?: "").any { it.equals(clean, ignoreCase = true) }
        return if (taken) NAME_TAKEN_TEXT else null
    }

    /** Count and length of a playlist from the slots (and the tracks cached for them). */
    private suspend fun recount(id: String) {
        val ids = playlists.getTrackIds(id)
        val known = tracks.getByIds(ids)
        playlists.setCounts(id, ids.size, known.sumOf { it.durationMs })
    }

    private fun rulesJson(rules: SmartRules): String =
        StoreJson.json.encodeToString(JsonObject.serializer(), StoreJson.json.encodeToJsonElement(SmartRules.serializer(), rules) as JsonObject)

    private companion object {
        const val MAX_ADD = 500
    }
}
