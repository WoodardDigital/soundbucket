package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.AlbumEntity
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileState
import com.woodarddigital.soundbucket.core.database.entity.DownloadMemberEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import com.woodarddigital.soundbucket.core.database.entity.DownloadTombstoneEntity
import com.woodarddigital.soundbucket.core.database.entity.EpisodeWithProgress
import com.woodarddigital.soundbucket.core.database.entity.PROGRESS_COLUMNS
import com.woodarddigital.soundbucket.core.database.entity.TrackEntity
import kotlinx.coroutines.flow.Flow

/** A finished file's key and where it is. */
data class DonePath(val fileKey: String, val path: String)

/** Aggregates over one group's files. Bytes of a file that is not done count what was written so far. */
data class GroupStats(
    val files: Int,
    val done: Int,
    val errors: Int,
    val active: Int,
    val totalBytes: Long,
    val doneBytes: Long,
)

/** A cover to keep: the id its URL is built from (an album id, a book id, a show id) and the art's hash. */
data class CoverRef(val id: String, val hash: String?)

@Dao
abstract class DownloadDao {
    // Groups

    @Query("SELECT * FROM downloads ORDER BY addedAt DESC, id")
    abstract fun observeAll(): Flow<List<DownloadEntity>>

    @Query("SELECT * FROM downloads ORDER BY addedAt DESC, id")
    abstract suspend fun all(): List<DownloadEntity>

    @Query("SELECT * FROM downloads WHERE id = :id")
    abstract fun observe(id: String): Flow<DownloadEntity?>

    @Query("SELECT * FROM downloads WHERE id = :id")
    abstract suspend fun get(id: String): DownloadEntity?

    @Upsert
    abstract suspend fun upsert(download: DownloadEntity)

    @Query("DELETE FROM downloads WHERE id = :id")
    abstract suspend fun deleteGroup(id: String)

    @Query("DELETE FROM downloads")
    abstract suspend fun deleteAllGroups()

    @Query("UPDATE downloads SET state = :state, error = :error, errorCode = :errorCode, note = :note WHERE id = :id")
    abstract suspend fun setState(id: String, state: String, error: String? = null, errorCode: String? = null, note: String? = null)

    @Query("UPDATE downloads SET error = :error, errorCode = :errorCode WHERE id = :id")
    abstract suspend fun setError(id: String, error: String?, errorCode: String?)

    @Query("UPDATE downloads SET note = :note WHERE id = :id")
    abstract suspend fun setNote(id: String, note: String?)

    @Query("UPDATE downloads SET stale = :stale WHERE id = :id")
    abstract suspend fun setStale(id: String, stale: Boolean)

    @Query("UPDATE downloads SET gone = :gone WHERE id = :id")
    abstract suspend fun setGone(id: String, gone: Boolean)

    @Query("SELECT * FROM downloads WHERE kind = :kind AND podcastId = :podcastId")
    abstract suspend fun episodesOfShow(kind: String, podcastId: String): List<DownloadEntity>

    @Query("SELECT COUNT(*) FROM downloads WHERE auto = 1 AND kind = 'episode'")
    abstract suspend fun autoEpisodeCount(): Int

    // Files

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    abstract suspend fun insertFiles(files: List<DownloadFileEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    abstract suspend fun insertMembers(members: List<DownloadMemberEntity>)

    @Query("SELECT * FROM download_files WHERE fileKey = :key")
    abstract suspend fun file(key: String): DownloadFileEntity?

    @Query("SELECT * FROM download_files WHERE fileKey IN (:keys)")
    abstract suspend fun files(keys: List<String>): List<DownloadFileEntity>

    @Query(
        "SELECT f.* FROM download_files f JOIN download_members m ON m.fileKey = f.fileKey " +
            "WHERE m.downloadId = :id ORDER BY m.position",
    )
    abstract suspend fun filesOf(id: String): List<DownloadFileEntity>

    @Query(
        "SELECT f.* FROM download_files f JOIN download_members m ON m.fileKey = f.fileKey " +
            "WHERE m.downloadId = :id ORDER BY m.position",
    )
    abstract fun observeFilesOf(id: String): Flow<List<DownloadFileEntity>>

    @Query("SELECT downloadId FROM download_members WHERE fileKey = :fileKey")
    abstract suspend fun groupsOf(fileKey: String): List<String>

    /** Files only this group lists: removing the group removes them too. */
    @Query(
        "SELECT f.* FROM download_files f JOIN download_members m ON m.fileKey = f.fileKey WHERE m.downloadId = :id " +
            "AND NOT EXISTS (SELECT 1 FROM download_members o WHERE o.fileKey = f.fileKey AND o.downloadId <> :id)",
    )
    abstract suspend fun unsharedFilesOf(id: String): List<DownloadFileEntity>

    @Query("DELETE FROM download_files WHERE fileKey IN (:keys)")
    abstract suspend fun deleteFiles(keys: List<String>)

    @Query("DELETE FROM download_files")
    abstract suspend fun deleteAllFiles()

    @Query("DELETE FROM download_members WHERE downloadId = :id AND fileKey IN (:keys)")
    abstract suspend fun deleteMembers(id: String, keys: List<String>)

    @Query("SELECT * FROM download_files WHERE state IN ('queued', 'active') ORDER BY fileKey")
    abstract suspend fun unfinishedFiles(): List<DownloadFileEntity>

    @Query(
        "UPDATE download_files SET bytesDone = :bytesDone, size = CASE WHEN :size > 0 THEN :size ELSE size END, " +
            "etag = COALESCE(:etag, etag), state = :state, errorCode = :errorCode, attempts = :attempts WHERE fileKey = :key",
    )
    abstract suspend fun updateFile(
        key: String,
        bytesDone: Long,
        size: Long,
        etag: String?,
        state: String,
        errorCode: String? = null,
        attempts: Int = 0,
    )

    @Query("UPDATE download_files SET state = :state, errorCode = :errorCode WHERE fileKey IN (:keys)")
    abstract suspend fun setFileState(keys: List<String>, state: String, errorCode: String? = null)

    /** The finished file's path, or null. Not suspending: the player's data source asks from its loader thread. */
    @Query("SELECT path FROM download_files WHERE fileKey = :key AND state = 'done'")
    abstract fun donePath(key: String): String?

    @Query("SELECT path FROM download_files WHERE path IS NOT NULL AND path != ''")
    abstract suspend fun allFilePaths(): List<String>

    @Query("SELECT fileKey, path FROM download_files WHERE state = 'done'")
    abstract suspend fun donePaths(): List<DonePath>

    @Query("SELECT fileKey, path FROM download_files WHERE state = 'done'")
    abstract fun observeDonePaths(): Flow<List<DonePath>>

    @Query("SELECT COALESCE(SUM(CASE WHEN size > 0 THEN size ELSE bytesDone END), 0) FROM download_files WHERE state = 'done'")
    abstract fun observeUsedBytes(): Flow<Long>

    @Query("SELECT COALESCE(SUM(CASE WHEN size > 0 THEN size ELSE bytesDone END), 0) FROM download_files WHERE state = 'done'")
    abstract suspend fun usedBytes(): Long

    /** Bytes still to fetch for files that are not done (a cap check counts these as already spoken for). */
    @Query("SELECT COALESCE(SUM(MAX(size - bytesDone, 0)), 0) FROM download_files WHERE state IN ('queued', 'active')")
    abstract suspend fun pendingBytes(): Long

    @Query(
        """
        SELECT COUNT(*) AS files,
          COALESCE(SUM(CASE WHEN f.state = 'done' THEN 1 ELSE 0 END), 0) AS done,
          COALESCE(SUM(CASE WHEN f.state = 'error' THEN 1 ELSE 0 END), 0) AS errors,
          COALESCE(SUM(CASE WHEN f.state = 'active' THEN 1 ELSE 0 END), 0) AS active,
          COALESCE(SUM(CASE WHEN f.size > 0 THEN f.size ELSE f.bytesDone END), 0) AS totalBytes,
          COALESCE(SUM(CASE WHEN f.state = 'done' AND f.size > 0 THEN f.size ELSE f.bytesDone END), 0) AS doneBytes
        FROM download_files f JOIN download_members m ON m.fileKey = f.fileKey WHERE m.downloadId = :id
        """,
    )
    abstract suspend fun stats(id: String): GroupStats

    /**
     * Recomputes a group's counters and state from its files. A paused (cancelled) group stays paused unless every file is
     * done; a group with a failed file and nothing left to run is an error.
     */
    @Transaction
    open suspend fun recompute(id: String, now: Long) {
        val group = get(id) ?: return
        val s = stats(id)
        val state = when {
            s.files > 0 && s.done == s.files -> DownloadState.COMPLETE
            group.state == DownloadState.PAUSED -> DownloadState.PAUSED
            s.errors > 0 && s.done + s.errors == s.files -> DownloadState.ERROR
            group.state == DownloadState.PREPARING && s.active == 0 -> DownloadState.PREPARING
            s.active > 0 || s.done > 0 -> DownloadState.DOWNLOADING
            else -> DownloadState.QUEUED
        }
        upsert(
            group.copy(
                state = state,
                fileCount = s.files,
                doneFiles = s.done,
                totalBytes = s.totalBytes,
                doneBytes = s.doneBytes,
                finishedAt = if (state == DownloadState.COMPLETE) group.finishedAt ?: now else null,
                // The message set by the worker stays while any file is still failed (the group may become an error later).
                error = if (s.errors > 0) group.error else null,
                errorCode = if (s.errors > 0) group.errorCode else null,
            ),
        )
    }

    /**
     * Records a download in one transaction: the group, any files it adds (a file that exists keeps its progress; one that
     * had failed goes back to queued), and the group's members. Returns the keys that still need fetching.
     */
    @Transaction
    open suspend fun register(
        group: DownloadEntity,
        files: List<DownloadFileEntity>,
        now: Long,
    ): List<String> {
        upsert(group)
        insertFiles(files)
        val present = files(files.map { it.fileKey }).associateBy { it.fileKey }
        val retry = present.values.filter { it.state == DownloadFileState.ERROR }.map { it.fileKey }
        if (retry.isNotEmpty()) setFileState(retry, DownloadFileState.QUEUED)
        insertMembers(files.mapIndexed { i, f -> DownloadMemberEntity(group.id, f.fileKey, i) })
        recompute(group.id, now)
        return present.values.filter { it.state != DownloadFileState.DONE }.map { it.fileKey }
    }

    // Reads for other screens

    /** The distinct album covers of the tracks in a group, for the cover prefetch. */
    @Query(
        "SELECT DISTINCT t.albumId AS id, t.coverHash AS hash FROM tracks t " +
            "JOIN download_members m ON m.fileKey = 'track:' || t.id WHERE m.downloadId = :groupId LIMIT 200",
    )
    abstract suspend fun trackCoversOf(groupId: String): List<CoverRef>

    /** Ids of every book with a complete download. */
    @Query("SELECT targetId FROM downloads WHERE kind = 'book' AND state = 'complete'")
    abstract fun observeDownloadedBookIds(): Flow<List<String>>

    @Query("SELECT targetId FROM downloads WHERE kind = 'episode' AND state = 'complete'")
    abstract fun observeDownloadedEpisodeIds(): Flow<List<String>>

    @Query("SELECT ownerId FROM download_files WHERE kind = 'track' AND state = 'done'")
    abstract fun observeDownloadedTrackIds(): Flow<List<String>>

    /** Cached tracks whose file is on this phone, for the offline Songs list and the "Downloaded" playlist. */
    @Query(
        "SELECT t.* FROM tracks t JOIN download_files f ON f.fileKey = 'track:' || t.id AND f.state = 'done' " +
            "ORDER BY t.title COLLATE NOCASE, t.id",
    )
    abstract fun observeDownloadedTracks(): Flow<List<TrackEntity>>

    /** Cached albums with at least one finished track on this phone (the offline Albums list). */
    @Query(
        "SELECT * FROM albums a WHERE EXISTS (SELECT 1 FROM tracks t JOIN download_files f " +
            "ON f.fileKey = 'track:' || t.id AND f.state = 'done' WHERE t.albumId = a.id) ORDER BY a.title COLLATE NOCASE, a.id",
    )
    abstract fun observeDownloadedAlbums(): Flow<List<AlbumEntity>>

    /** Cached episodes whose download is complete, newest first, with their progress. */
    @Query(
        "SELECT e.*, $PROGRESS_COLUMNS FROM episodes e JOIN downloads d ON d.id = 'episode:' || e.id AND d.state = 'complete' " +
            "LEFT JOIN progress p ON p.targetType = 'episode' AND p.targetId = e.id ORDER BY e.pubDate DESC, e.id",
    )
    abstract fun observeDownloadedEpisodes(): Flow<List<EpisodeWithProgress>>

    // Tombstones

    @Upsert
    abstract suspend fun upsertTombstone(tombstone: DownloadTombstoneEntity)

    @Query("DELETE FROM download_tombstones WHERE `key` = :key")
    abstract suspend fun deleteTombstone(key: String)

    @Query("SELECT EXISTS(SELECT 1 FROM download_tombstones WHERE `key` = :key)")
    abstract suspend fun isTombstoned(key: String): Boolean

    @Query("SELECT `key` FROM download_tombstones WHERE podcastId = :podcastId")
    abstract suspend fun tombstonedOfShow(podcastId: String): List<String>

    /** The web keeps the last 500 per show; so does this. */
    @Query(
        "DELETE FROM download_tombstones WHERE podcastId = :podcastId AND `key` NOT IN " +
            "(SELECT `key` FROM download_tombstones WHERE podcastId = :podcastId ORDER BY at DESC LIMIT 500)",
    )
    abstract suspend fun trimTombstones(podcastId: String)

    @Query("DELETE FROM download_tombstones")
    abstract suspend fun clearTombstones()

    // Rules

    @Query("SELECT * FROM auto_rules ORDER BY title COLLATE NOCASE, id")
    abstract fun observeRules(): Flow<List<AutoRuleEntity>>

    @Query("SELECT * FROM auto_rules ORDER BY title COLLATE NOCASE, id")
    abstract suspend fun rules(): List<AutoRuleEntity>

    @Query("SELECT * FROM auto_rules WHERE id = :id")
    abstract fun observeRule(id: String): Flow<AutoRuleEntity?>

    @Query("SELECT * FROM auto_rules WHERE id = :id")
    abstract suspend fun rule(id: String): AutoRuleEntity?

    @Upsert
    abstract suspend fun upsertRule(rule: AutoRuleEntity)

    @Query("DELETE FROM auto_rules WHERE id = :id")
    abstract suspend fun deleteRule(id: String)

    @Query("DELETE FROM auto_rules")
    abstract suspend fun deleteAllRules()
}
