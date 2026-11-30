package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.PlaylistAliasEntity
import com.woodarddigital.soundbucket.core.database.entity.PlaylistEntity
import com.woodarddigital.soundbucket.core.database.entity.PlaylistSummaryRow
import com.woodarddigital.soundbucket.core.database.entity.PlaylistTrackEntity
import com.woodarddigital.soundbucket.core.database.entity.TrackEntity
import kotlinx.coroutines.flow.Flow

@Dao
abstract class PlaylistDao {
    /** Insert-or-update of the list columns only; cached detail columns survive. */
    @Upsert(entity = PlaylistEntity::class)
    abstract suspend fun upsertSummaries(rows: List<PlaylistSummaryRow>)

    /** Full-row upsert (the detail columns included). */
    @Upsert
    abstract suspend fun upsertPlaylist(playlist: PlaylistEntity)

    /** All playlists, the Liked Songs entry (`kind = liked`) first, then by name. */
    @Query(
        "SELECT * FROM playlists ORDER BY CASE kind WHEN 'liked' THEN 0 ELSE 1 END, name COLLATE NOCASE, id",
    )
    abstract fun observeAll(): Flow<List<PlaylistEntity>>

    @Query("SELECT * FROM playlists WHERE id = :id")
    abstract fun observeById(id: String): Flow<PlaylistEntity?>

    @Query("SELECT * FROM playlists WHERE id = :id")
    abstract suspend fun getById(id: String): PlaylistEntity?

    @Query("DELETE FROM playlists WHERE id = :id")
    abstract suspend fun delete(id: String)

    @Query("DELETE FROM playlists")
    protected abstract suspend fun deleteAllPlaylists()

    @Query("DELETE FROM playlists WHERE id NOT IN (:keepIds)")
    protected abstract suspend fun deleteNotIn(keepIds: List<String>)

    /** Applies a full playlists list: rows missing from [rows] are removed (their track slots cascade). */
    @Transaction
    open suspend fun replaceSummaries(rows: List<PlaylistSummaryRow>) {
        if (rows.isEmpty()) deleteAllPlaylists() else deleteNotIn(rows.map { it.id })
        upsertSummaries(rows)
    }

    @Query("SELECT * FROM playlists WHERE name LIKE :pattern ESCAPE '\\' ORDER BY name COLLATE NOCASE LIMIT :limit")
    protected abstract suspend fun searchRaw(pattern: String, limit: Int): List<PlaylistEntity>

    suspend fun search(query: String, limit: Int = 50): List<PlaylistEntity> =
        likePattern(query)?.let { searchRaw(it, limit) }.orEmpty()

    // --- tracks ---

    /** The playlist's tracks in playlist order. Slots whose track is not cached are skipped; see [observeTrackIds]. */
    @Query(
        "SELECT t.* FROM playlist_tracks pt JOIN tracks t ON t.id = pt.trackId WHERE pt.playlistId = :playlistId " +
            "ORDER BY pt.position",
    )
    abstract fun observeTracks(playlistId: String): Flow<List<TrackEntity>>

    /** Every slot's track id in playlist order (cached or not). */
    @Query("SELECT trackId FROM playlist_tracks WHERE playlistId = :playlistId ORDER BY position")
    abstract fun observeTrackIds(playlistId: String): Flow<List<String>>

    @Query("SELECT trackId FROM playlist_tracks WHERE playlistId = :playlistId ORDER BY position")
    abstract suspend fun getTrackIds(playlistId: String): List<String>

    /** Playlists that already contain [trackId] (for the add-to-playlist sheet). */
    @Query("SELECT DISTINCT playlistId FROM playlist_tracks WHERE trackId = :trackId")
    abstract fun observePlaylistIdsContaining(trackId: String): Flow<List<String>>

    @Query("DELETE FROM playlist_tracks WHERE playlistId = :playlistId")
    protected abstract suspend fun deleteSlots(playlistId: String)

    @Upsert
    protected abstract suspend fun upsertSlots(slots: List<PlaylistTrackEntity>)

    /** Replaces the playlist's track order. The playlist row must exist. Duplicates are allowed. */
    @Transaction
    open suspend fun replaceTracks(playlistId: String, trackIds: List<String>) {
        deleteSlots(playlistId)
        upsertSlots(trackIds.mapIndexed { i, id -> PlaylistTrackEntity(playlistId, i, id) })
    }

    /** Stores a playlist detail atomically: the full row and its ordered track ids. */
    @Transaction
    open suspend fun replaceDetail(playlist: PlaylistEntity, trackIds: List<String>) {
        upsertPlaylist(playlist)
        replaceTracks(playlist.id, trackIds)
    }

    /** Names of every playlist but Liked Songs and [exceptId], to refuse a duplicate before it is queued. */
    @Query("SELECT name FROM playlists WHERE kind != 'liked' AND kind != 'downloaded' AND id != :exceptId")
    abstract suspend fun getAllManualNames(exceptId: String): List<String>

    // --- local edits (A4): the optimistic side of the playlist writes ---

    @Query("UPDATE playlists SET name = :name, updatedAt = :at WHERE id = :id")
    abstract suspend fun rename(id: String, name: String, at: Long)

    @Query("UPDATE playlists SET coverAlbumId = :albumId, coverHash = :hash, updatedAt = :at WHERE id = :id")
    abstract suspend fun setCover(id: String, albumId: String?, hash: String?, at: Long)

    @Query("UPDATE playlists SET rulesJson = :json, updatedAt = :at WHERE id = :id")
    abstract suspend fun setRules(id: String, json: String, at: Long)

    @Query("UPDATE playlists SET trackCount = :count, durationMs = :durationMs WHERE id = :id")
    abstract suspend fun setCounts(id: String, count: Int, durationMs: Long)

    /** Appends [trackIds] that are not already in the playlist, in order, and returns the ones that were added. */
    @Transaction
    open suspend fun appendTracks(playlistId: String, trackIds: List<String>): List<String> {
        val existing = getTrackIds(playlistId)
        val seen = existing.toHashSet()
        val added = trackIds.filter { seen.add(it) }
        if (added.isNotEmpty()) replaceTracks(playlistId, existing + added)
        return added
    }

    /** Drops one track from the playlist; the slots after it close the gap. Returns whether it was there. */
    @Transaction
    open suspend fun removeTrack(playlistId: String, trackId: String): Boolean {
        val existing = getTrackIds(playlistId)
        if (trackId !in existing) return false
        replaceTracks(playlistId, existing - trackId)
        return true
    }

    /**
     * Gives a playlist created offline its real id: the row and its slots move, nothing else changes, and the alias
     * [oldId] -> [newId] is kept (also when the row was deleted meanwhile) so later lookups by the old id find the new one.
     */
    @Transaction
    open suspend fun remapId(oldId: String, newId: String, at: Long = 0) {
        upsertAlias(PlaylistAliasEntity(oldId, newId, at))
        val row = getById(oldId) ?: return
        val ids = getTrackIds(oldId)
        delete(oldId)
        upsertPlaylist(row.copy(id = newId))
        replaceTracks(newId, ids)
    }

    // --- aliases: a local- id the server has since replaced ---

    @Upsert
    abstract suspend fun upsertAlias(alias: PlaylistAliasEntity)

    @Query("SELECT serverId FROM playlist_aliases WHERE localId = :localId")
    abstract suspend fun aliasFor(localId: String): String?

    @Query("SELECT serverId FROM playlist_aliases")
    abstract suspend fun aliasedServerIds(): List<String>

    @Query("DELETE FROM playlist_aliases WHERE createdAt < :before")
    abstract suspend fun deleteAliasesBefore(before: Long)

    /** [observeById] that follows an alias: a screen opened on a `local-` id keeps showing the playlist after its create. */
    @Query(
        "SELECT * FROM playlists WHERE id = COALESCE((SELECT serverId FROM playlist_aliases WHERE localId = :id), :id)",
    )
    abstract fun observeResolved(id: String): Flow<PlaylistEntity?>

    /** [observeTracks] that follows an alias. */
    @Query(
        "SELECT t.* FROM playlist_tracks pt JOIN tracks t ON t.id = pt.trackId " +
            "WHERE pt.playlistId = COALESCE((SELECT serverId FROM playlist_aliases WHERE localId = :id), :id) ORDER BY pt.position",
    )
    abstract fun observeTracksResolved(id: String): Flow<List<TrackEntity>>
}
