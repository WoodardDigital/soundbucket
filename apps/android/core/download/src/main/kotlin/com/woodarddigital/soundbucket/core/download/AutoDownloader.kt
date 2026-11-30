package com.woodarddigital.soundbucket.core.download

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import com.woodarddigital.soundbucket.core.data.PodcastsRepository
import com.woodarddigital.soundbucket.core.data.TimeProvider
import com.woodarddigital.soundbucket.core.database.dao.DownloadDao
import com.woodarddigital.soundbucket.core.database.dao.ProgressDao
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleEntity
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleKind
import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** True while the device is on an unmetered network (Wi-Fi, Ethernet). */
fun interface NetworkGate {
    fun unmetered(): Boolean
}

class AndroidNetworkGate(context: Context) : NetworkGate {
    private val manager = context.getSystemService(ConnectivityManager::class.java)

    override fun unmetered(): Boolean {
        val network = manager?.activeNetwork ?: return false
        val caps = manager.getNetworkCapabilities(network) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
    }
}

/** What a run did, for tests and the screen. */
data class AutoRunSummary(val started: Int = 0, val removed: Int = 0, val skippedForSpace: Int = 0, val ran: Boolean = false)

/**
 * The auto-download rules: which things the user wants kept, evaluated by one periodic job (12 h, flex 4 h, unmetered,
 * battery not low, charging by setting) and when the app comes to the foreground on Wi-Fi.
 *
 * A run (1) removes copies the rules or the "remove finished" setting say to remove, then (2) tops up: it fetches what the
 * rules want that is not on the phone, within the storage cap, skipping anything the user removed by hand.
 */
@Singleton
class AutoDownloader @Inject constructor(
    private val dao: DownloadDao,
    private val progress: ProgressDao,
    private val manager: DownloadManager,
    private val sources: DownloadSources,
    private val podcasts: PodcastsRepository,
    private val settings: DownloadSettings,
    private val network: NetworkGate,
    private val scheduler: AutoDownloadScheduler,
    private val time: TimeProvider,
) {
    private val lock = Mutex()

    fun observeRules(): Flow<List<AutoRuleEntity>> = dao.observeRules()
    fun observeRule(id: String): Flow<AutoRuleEntity?> = dao.observeRule(id)

    suspend fun setRule(rule: AutoRuleEntity) {
        dao.upsertRule(rule)
        // Turning a rule on is a fresh start: what the user removed under an earlier version of it may come back.
        if (rule.kind != AutoRuleKind.PODCAST) dao.deleteTombstone(DownloadKind.groupId(rule.kind, rule.targetId))
        scheduler.reconcile(hasRules = true)
    }

    suspend fun clearRule(id: String) {
        dao.deleteRule(id)
        scheduler.reconcile(hasRules = dao.rules().isNotEmpty())
    }

    /** Keeps the periodic job in step with the rules and the charging setting (called at start-up). */
    suspend fun reconcileSchedule() = scheduler.reconcile(hasRules = dao.rules().isNotEmpty())

    /**
     * Evaluates every rule once. [requireUnmetered] is for the foreground trigger; the periodic job's own constraint
     * already guarantees it. Never throws for a failed refresh: the next run tries again.
     */
    suspend fun run(requireUnmetered: Boolean): AutoRunSummary = lock.withLock {
        val s = settings.current()
        val rules = dao.rules()
        val sweep = s.removeFinished
        if (rules.isEmpty() && sweep == RemoveFinished.NEVER) return AutoRunSummary()
        if (requireUnmetered && !network.unmetered()) return AutoRunSummary()
        val now = time.now()
        var started = 0
        var removed = sweepFinished(sweep, now)
        var skipped = 0
        for (rule in rules) {
            val r = try {
                when (rule.kind) {
                    AutoRuleKind.PODCAST -> runPodcast(rule, now)
                    else -> runCollection(rule)
                }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (_: Exception) {
                AutoRunSummary()
            }
            started += r.started
            removed += r.removed
            skipped += r.skippedForSpace
        }
        settings.markRulesRun(now)
        manager.reconcile()
        AutoRunSummary(started, removed, skipped, ran = true)
    }

    private suspend fun ownedEpisodes(podcastId: String? = null): List<OwnedEpisode> {
        val groups = dao.all().filter { it.kind == DownloadKind.EPISODE && (podcastId == null || it.podcastId == podcastId) }
        return groups.map { g ->
            val p = progress.get(ProgressTargetType.EPISODE, g.targetId)
            OwnedEpisode(
                id = g.targetId, auto = g.auto, complete = g.state == DownloadState.COMPLETE,
                inProgress = p != null && p.positionMs > 0 && !p.isFinished, finished = p?.isFinished == true,
                playedAt = p?.takeIf { it.isFinished }?.let { it.finishedAt ?: it.clientUpdatedAt }, bytes = g.totalBytes,
            )
        }
    }

    private suspend fun sweepFinished(sweep: RemoveFinished, now: Long): Int {
        val ids = AutoRulePlanner.finishedToRemove(ownedEpisodes(), sweep.afterMs, now)
        // Only the copy goes: nothing on the server changes and nothing is tombstoned (the user did not choose this one).
        ids.forEach { manager.remove(DownloadKind.groupId(DownloadKind.EPISODE, it), byUser = false) }
        return ids.size
    }

    private suspend fun runPodcast(rule: AutoRuleEntity, now: Long): AutoRunSummary {
        podcasts.refreshEpisodes(rule.targetId, newestFirst = true, force = true)
        val episodes = podcasts.observeEpisodes(rule.targetId, newestFirst = true).first()
        val owned = ownedEpisodes(rule.targetId)
        val plan = AutoRulePlanner.podcast(
            rule.keepCount, rule.deletePlayedDays, episodes.map(::candidate), owned,
            dao.tombstonedOfShow(rule.targetId).toSet(), now,
        )
        plan.drop.forEach { manager.remove(DownloadKind.groupId(DownloadKind.EPISODE, it), byUser = false) }
        val cap = settings.current().capBytes
        val budget = StoragePolicy.budget(dao.usedBytes(), dao.pendingBytes(), cap)
        val fit = AutoRulePlanner.withinBudget(plan.fetch, budget)
        var started = 0
        var noRoom = plan.fetch.size - fit.size
        for ((i, c) in fit.withIndex()) {
            val r = manager.start(DownloadKind.EPISODE, c.id, userInitiated = false, auto = true)
            if (r == StartResult.Started) started++
            // The real size is only known from the episode's own record: out of room means stop, newest first.
            if (r is StartResult.NoRoom) {
                noRoom += fit.size - i
                break
            }
        }
        return AutoRunSummary(started, plan.drop.size, noRoom)
    }

    private suspend fun runCollection(rule: AutoRuleEntity): AutoRunSummary {
        val kind = if (rule.kind == AutoRuleKind.LIKED) DownloadKind.LIKED else DownloadKind.PLAYLIST
        val id = DownloadKind.groupId(kind, rule.targetId)
        if (dao.isTombstoned(id)) return AutoRunSummary()
        val existing = dao.get(id)
        return when {
            existing == null -> when (manager.start(kind, rule.targetId, userInitiated = false, auto = true)) {
                StartResult.Started -> AutoRunSummary(started = 1)
                is StartResult.NoRoom -> AutoRunSummary(skippedForSpace = 1)
                else -> AutoRunSummary()
            }
            existing.state == DownloadState.COMPLETE -> {
                // Keep the copy current: a changed playlist is brought up to date (still within the cap).
                val fresh = (sources.plan(kind, rule.targetId) as? PlanResult.Ok)?.plan
                if (fresh != null && fresh.signature != existing.contentHash) {
                    when (manager.update(id, byRule = true)) {
                        StartResult.Started -> AutoRunSummary(started = 1)
                        is StartResult.NoRoom -> AutoRunSummary(skippedForSpace = 1)
                        else -> AutoRunSummary()
                    }
                } else AutoRunSummary()
            }
            else -> AutoRunSummary()
        }
    }

    private fun candidate(e: EpisodeSummary) = EpisodeCandidate(
        id = e.id, isTrailer = e.type == "trailer", finished = e.progress?.isFinished == true,
        inProgress = e.progress != null && e.progress!!.positionMs > 0 && !e.progress!!.isFinished,
        canDownload = e.canDownload, size = 0,
    )
}
