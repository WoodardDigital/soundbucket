package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.PROGRESS_COLUMNS
import com.woodarddigital.soundbucket.core.database.entity.SermonEntity
import com.woodarddigital.soundbucket.core.database.entity.SermonListMemberEntity
import com.woodarddigital.soundbucket.core.database.entity.SermonSummaryRow
import com.woodarddigital.soundbucket.core.database.entity.SermonWithProgress
import kotlinx.coroutines.flow.Flow

/** The Sermons list filter; [key] is what the SQL compares. */
enum class SermonStatus(internal val key: String) {
    ALL("all"),
    UNPLAYED("unplayed"),
    IN_PROGRESS("inprogress"),
    PLAYED("played"),

    /** Local only: sermons with a complete download. */
    DOWNLOADED("downloaded"),
}

@Dao
abstract class SermonDao {
    /** Insert-or-update of the list columns only; the detail columns survive. */
    @Upsert(entity = SermonEntity::class)
    abstract suspend fun upsertSummaries(rows: List<SermonSummaryRow>)

    @Upsert
    abstract suspend fun upsert(sermon: SermonEntity)

    @Query("SELECT * FROM sermons WHERE id = :id")
    abstract fun observeById(id: String): Flow<SermonEntity?>

    @Query("SELECT * FROM sermons WHERE id = :id")
    abstract suspend fun getById(id: String): SermonEntity?

    @Query("SELECT EXISTS(SELECT 1 FROM sermons WHERE id = :id)")
    abstract suspend fun exists(id: String): Boolean

    @Query(
        """
        SELECT s.*, $PROGRESS_COLUMNS FROM sermons s
        LEFT JOIN progress p ON p.targetType = 'book' AND p.targetId = s.id
        WHERE (:listKey IS NULL
               OR s.id IN (SELECT sermonId FROM sermon_list_members WHERE listKey = :listKey)
               OR EXISTS (SELECT 1 FROM downloads d WHERE d.id = 'book:' || s.id AND d.state = 'complete'))
          AND (:preacherId IS NULL OR s.preacherId = :preacherId)
          AND (:seriesId IS NULL OR s.seriesId = :seriesId)
          AND (:pattern IS NULL OR s.title LIKE :pattern ESCAPE '\' OR s.preacherName LIKE :pattern ESCAPE '\'
               OR s.seriesName LIKE :pattern ESCAPE '\')
          AND (:status = 'all'
            OR (:status = 'inprogress' AND COALESCE(p.positionMs, 0) > 0 AND COALESCE(p.isFinished, 0) = 0)
            OR (:status = 'played' AND COALESCE(p.isFinished, 0) = 1)
            OR (:status = 'unplayed' AND COALESCE(p.positionMs, 0) = 0 AND COALESCE(p.isFinished, 0) = 0)
            OR (:status = 'downloaded' AND EXISTS (
                SELECT 1 FROM downloads d WHERE d.id = 'book:' || s.id AND d.state = 'complete')))
        ORDER BY CASE WHEN s.preachedOn IS NULL THEN 1 ELSE 0 END, s.preachedOn DESC, s.addedAt DESC,
          s.title COLLATE NOCASE ASC, s.id ASC
        """,
    )
    protected abstract fun observeListRaw(
        listKey: String?,
        preacherId: String?,
        seriesId: String?,
        pattern: String?,
        status: String,
    ): Flow<List<SermonWithProgress>>

    /**
     * The cached sermons matching the filters, newest preached first (then newest added). Null filters are off.
     * With a [listKey] only the query's own members show (what the server last returned for it, plus the pages loaded
     * after), and downloaded sermons, which stay for offline use; a sermon only another query still lists is not part
     * of this list. A null [listKey] lists every cached row.
     */
    fun observeList(
        listKey: String? = null,
        preacherId: String? = null,
        seriesId: String? = null,
        query: String? = null,
        status: SermonStatus = SermonStatus.ALL,
    ): Flow<List<SermonWithProgress>> = observeListRaw(listKey, preacherId, seriesId, likePattern(query), status.key)

    // --- list membership (pruning) ---

    @Query("SELECT sermonId FROM sermon_list_members WHERE listKey = :listKey AND position < :before ORDER BY position")
    abstract suspend fun memberIds(listKey: String, before: Int): List<String>

    @Query("DELETE FROM sermon_list_members WHERE listKey = :listKey AND position < :before")
    protected abstract suspend fun deleteMembers(listKey: String, before: Int)

    @Upsert
    protected abstract suspend fun upsertMembers(rows: List<SermonListMemberEntity>)

    /**
     * Rows nothing lists any more: not a member of any query, and not downloaded (a downloaded sermon stays so the
     * offline list can show it).
     */
    @Query(
        """
        DELETE FROM sermons WHERE id IN (:ids)
          AND id NOT IN (SELECT sermonId FROM sermon_list_members)
          AND ('book:' || id) NOT IN (SELECT id FROM downloads)
        """,
    )
    protected abstract suspend fun pruneOrphans(ids: List<String>)

    @Query("SELECT sermonId FROM sermon_list_members WHERE listKey = :listKey AND position >= :from ORDER BY position")
    protected abstract suspend fun memberIdsFrom(listKey: String, from: Int): List<String>

    /**
     * Page one of [listKey]: [ids] (server order) become its first members and what the page no longer returns is
     * pruned. When the page is not the whole list ([wholeList] false), only the part the page covers is compared for
     * pruning; the members of later pages stay, renumbered after page one in their old order. Positions shift when
     * the server adds a sermon, so a sermon that slid off page one stays listed instead of leaving a hole.
     */
    @Transaction
    open suspend fun replaceMembers(listKey: String, ids: List<String>, wholeList: Boolean) {
        val covered = if (wholeList) Int.MAX_VALUE else ids.size
        val before = memberIds(listKey, covered) // old page one, in position order
        val fresh = ids.toSet()
        val missing = before.filter { it !in fresh } // gone from page one: removed, or slid onto page two
        // Each sermon new to page one pushes one old one down; those are the last of the missing ones.
        val newcomers = ids.count { it !in before.toSet() }
        val slid = if (wholeList) emptyList() else missing.takeLast(newcomers)
        val removed = missing - slid.toSet()
        val later = if (wholeList) emptyList() else memberIdsFrom(listKey, covered)
        val rest = (slid + later).distinct().filter { it !in fresh && it !in removed }
        deleteMembers(listKey, Int.MAX_VALUE)
        upsertMembers((ids + rest).mapIndexed { i, id -> SermonListMemberEntity(listKey, id, i) })
        // Chunked: SQLite caps the number of variables in one statement.
        removed.chunked(500).forEach { pruneOrphans(it) }
    }

    @Query("SELECT COUNT(*) FROM sermon_list_members WHERE listKey = :listKey")
    protected abstract suspend fun memberCount(listKey: String): Int

    /** A later page: appended after the members already loaded. */
    @Transaction
    open suspend fun appendMembers(listKey: String, ids: List<String>) {
        val start = memberCount(listKey)
        upsertMembers(ids.mapIndexed { i, id -> SermonListMemberEntity(listKey, id, start + i) })
    }

    @Query("DELETE FROM sermons")
    abstract suspend fun deleteAll()
}
