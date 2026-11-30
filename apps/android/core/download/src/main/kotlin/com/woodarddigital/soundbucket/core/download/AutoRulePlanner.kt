package com.woodarddigital.soundbucket.core.download

/** An episode of a show as the server lists it. */
data class EpisodeCandidate(
    val id: String,
    val isTrailer: Boolean,
    val finished: Boolean,
    val inProgress: Boolean,
    val canDownload: Boolean,
    val size: Long,
)

/** An episode copy that is already on the phone (or on its way). */
data class OwnedEpisode(
    val id: String,
    val auto: Boolean,
    val complete: Boolean,
    val inProgress: Boolean,
    val finished: Boolean,
    /** When it was finished, if known. */
    val playedAt: Long?,
    val bytes: Long,
)

data class PodcastPlan(val fetch: List<EpisodeCandidate>, val drop: List<String>)

/**
 * The rule logic, with no I/O. A podcast rule "keep the newest [keepCount] unplayed, delete played after X days":
 *
 * - wanted: the first N episodes (newest first) that are not trailers, not finished and downloadable.
 * - fetch: wanted episodes with no copy (in any state) and no tombstone.
 * - drop: copies *the rule made* (auto, complete), never one in progress, that are either unplayed but older than the
 *   newest N, or played at least [deletePlayedDays] days ago. A played copy with no delete-after setting stays.
 *
 * [drop] is applied before [fetch] so the room it frees counts; [withinBudget] then stops at the first episode that does
 * not fit, so a tight cap never skips the newest one to take an older one.
 */
object AutoRulePlanner {
    const val DAY_MS = 24L * 3_600_000

    fun podcast(
        keepCount: Int,
        deletePlayedDays: Int?,
        episodesNewestFirst: List<EpisodeCandidate>,
        owned: List<OwnedEpisode>,
        tombstoned: Set<String>,
        now: Long,
    ): PodcastPlan {
        if (keepCount <= 0) return PodcastPlan(emptyList(), emptyList())
        val wanted = episodesNewestFirst.filter { !it.isTrailer && !it.finished && it.canDownload }.take(keepCount)
        val wantedIds = wanted.map { it.id }.toSet()
        val have = owned.map { it.id }.toSet()
        val fetch = wanted.filter { it.id !in have && "episode:${it.id}" !in tombstoned && it.id !in tombstoned }
        val drop = owned.filter { o ->
            o.auto && o.complete && !o.inProgress && when {
                !o.finished -> o.id !in wantedIds
                deletePlayedDays != null -> o.playedAt != null && now - o.playedAt >= deletePlayedDays * DAY_MS
                else -> false
            }
        }.map { it.id }
        return PodcastPlan(fetch, drop)
    }

    /** The prefix of [candidates] whose sizes fit in [budget] (an unknown size counts as 0). */
    fun withinBudget(candidates: List<EpisodeCandidate>, budget: Long): List<EpisodeCandidate> {
        var left = budget
        val out = ArrayList<EpisodeCandidate>()
        for (c in candidates) {
            if (c.size > left) break
            left -= c.size
            out += c
        }
        return out
    }

    /** Finished episodes the global "remove finished" setting sweeps: finished at least [afterMs] ago. */
    fun finishedToRemove(owned: List<OwnedEpisode>, afterMs: Long?, now: Long): List<String> =
        if (afterMs == null) emptyList()
        else owned.filter { it.complete && it.finished && !it.inProgress && it.playedAt != null && now - it.playedAt >= afterMs }
            .map { it.id }
}
