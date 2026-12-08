package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.EpisodeEntity
import com.woodarddigital.soundbucket.core.database.entity.EpisodeSummaryRow
import com.woodarddigital.soundbucket.core.database.entity.EpisodeSummaryStateRow
import com.woodarddigital.soundbucket.core.database.entity.EpisodeWithProgress
import com.woodarddigital.soundbucket.core.database.entity.PROGRESS_COLUMNS
import com.woodarddigital.soundbucket.core.database.entity.PodcastEntity
import com.woodarddigital.soundbucket.core.database.entity.PodcastSummaryRow
import kotlinx.coroutines.flow.Flow

@Dao
abstract class PodcastDao {
    /** Insert-or-update of the list columns only; cached detail columns survive. */
    @Upsert(entity = PodcastEntity::class)
    abstract suspend fun upsertSummaries(rows: List<PodcastSummaryRow>)

    /** Full-row upsert (the detail columns included). */
    @Upsert
    abstract suspend fun upsertPodcast(podcast: PodcastEntity)

    @Query("SELECT * FROM podcasts WHERE id = :id")
    abstract fun observeById(id: String): Flow<PodcastEntity?>

    @Query("SELECT * FROM podcasts WHERE id = :id")
    abstract suspend fun getById(id: String): PodcastEntity?

    /** Followed shows, latest episode first (shows with none last). */
    @Query(
        "SELECT * FROM podcasts WHERE followed = 1 " +
            "ORDER BY COALESCE(latestEpisodeAt, 0) DESC, title COLLATE NOCASE, id",
    )
    abstract fun observeFollowed(): Flow<List<PodcastEntity>>

    /** Shows in the library that the user does not follow, by title. */
    @Query("SELECT * FROM podcasts WHERE followed = 0 ORDER BY title COLLATE NOCASE, id")
    abstract fun observeNotFollowed(): Flow<List<PodcastEntity>>

    @Query("SELECT * FROM podcasts ORDER BY title COLLATE NOCASE, id")
    abstract fun observeAll(): Flow<List<PodcastEntity>>

    @Query(
        "SELECT * FROM podcasts WHERE title LIKE :pattern ESCAPE '\\' OR author LIKE :pattern ESCAPE '\\' " +
            "ORDER BY title COLLATE NOCASE LIMIT :limit",
    )
    protected abstract suspend fun searchPodcastsRaw(pattern: String, limit: Int): List<PodcastEntity>

    suspend fun searchPodcasts(query: String, limit: Int = 50): List<PodcastEntity> =
        likePattern(query)?.let { searchPodcastsRaw(it, limit) }.orEmpty()

    @Query("DELETE FROM podcasts WHERE id = :id")
    abstract suspend fun deletePodcast(id: String)

    @Query("UPDATE podcasts SET followed = :followed WHERE id = :id")
    abstract suspend fun setFollowed(id: String, followed: Boolean)

    @Query("UPDATE episodes SET pinned = :pinned WHERE id = :id")
    abstract suspend fun setPinned(id: String, pinned: Boolean)

    // --- episodes ---

    @Upsert(entity = EpisodeEntity::class)
    protected abstract suspend fun upsertEpisodeSummaryRows(rows: List<EpisodeSummaryRow>)

    @Upsert(entity = EpisodeEntity::class)
    protected abstract suspend fun upsertEpisodeSummaryStateRows(rows: List<EpisodeSummaryStateRow>)

    /**
     * Upserts the list columns of episodes. [states] maps an episode id to the copy state the server sent with it; an
     * episode without an entry keeps whatever state is stored (cached detail columns survive either way).
     */
    open suspend fun upsertEpisodeSummaries(rows: List<EpisodeSummaryRow>, states: Map<String, String> = emptyMap()) {
        val (withState, plain) = rows.partition { it.id in states }
        if (plain.isNotEmpty()) upsertEpisodeSummaryRows(plain)
        if (withState.isNotEmpty()) upsertEpisodeSummaryStateRows(withState.map { EpisodeSummaryStateRow(it, states.getValue(it.id)) })
    }

    @Upsert
    abstract suspend fun upsertEpisode(episode: EpisodeEntity)

    @Query(
        "SELECT e.*, $PROGRESS_COLUMNS FROM episodes e " +
            "LEFT JOIN progress p ON p.targetType = 'episode' AND p.targetId = e.id WHERE e.id = :id",
    )
    abstract fun observeEpisode(id: String): Flow<EpisodeWithProgress?>

    @Query("SELECT * FROM episodes WHERE id = :id")
    abstract suspend fun getEpisode(id: String): EpisodeEntity?

    @Query(
        """
        SELECT e.*, $PROGRESS_COLUMNS FROM episodes e
        LEFT JOIN progress p ON p.targetType = 'episode' AND p.targetId = e.id
        WHERE e.podcastId = :podcastId
        ORDER BY
          CASE WHEN :newestFirst = 1 THEN e.pubDate END DESC,
          CASE WHEN :newestFirst = 0 THEN e.pubDate END ASC,
          e.id ASC
        LIMIT :limit
        """,
    )
    abstract fun observeEpisodes(podcastId: String, newestFirst: Boolean = true, limit: Int = -1): Flow<List<EpisodeWithProgress>>

    /** Episodes of followed shows, newest first. */
    @Query(
        """
        SELECT e.*, $PROGRESS_COLUMNS FROM episodes e
        JOIN podcasts pd ON pd.id = e.podcastId AND pd.followed = 1
        LEFT JOIN progress p ON p.targetType = 'episode' AND p.targetId = e.id
        ORDER BY e.pubDate DESC, e.id ASC
        LIMIT :limit
        """,
    )
    abstract fun observeFollowedEpisodes(limit: Int = 50): Flow<List<EpisodeWithProgress>>

    @Query(
        "SELECT * FROM episodes WHERE title LIKE :pattern ESCAPE '\\' OR podcastTitle LIKE :pattern ESCAPE '\\' " +
            "ORDER BY pubDate DESC LIMIT :limit",
    )
    protected abstract suspend fun searchEpisodesRaw(pattern: String, limit: Int): List<EpisodeEntity>

    suspend fun searchEpisodes(query: String, limit: Int = 50): List<EpisodeEntity> =
        likePattern(query)?.let { searchEpisodesRaw(it, limit) }.orEmpty()

    @Query("DELETE FROM episodes WHERE podcastId = :podcastId")
    abstract suspend fun deleteEpisodesOf(podcastId: String)
}
