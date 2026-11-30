package com.woodarddigital.soundbucket.core.download

import com.woodarddigital.soundbucket.core.data.TimeProvider
import com.woodarddigital.soundbucket.core.database.dao.DownloadDao
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleKind
import com.woodarddigital.soundbucket.core.database.entity.DownloadEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileState
import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import com.woodarddigital.soundbucket.core.database.entity.DownloadTombstoneEntity
import java.io.File
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/** What happened when something was asked to download. */
sealed interface StartResult {
    data object Started : StartResult
    data object AlreadyDownloaded : StartResult
    data object AlreadyRunning : StartResult

    /** `canDownload` is false for the account (the web hides the button; a 403 `download_forbidden` waits behind it). */
    data object NotAllowed : StartResult

    /** Nothing cached and no way to ask the server (offline), or it is gone. */
    data object Unavailable : StartResult
    data class NoRoom(val why: NoRoomReason) : StartResult
}

/**
 * Creates, cancels, retries and removes downloads. It keeps the Room records; the workers ([DownloadEngine]) fill the
 * files. Tombstones record what the user removed by hand so auto-download rules do not fetch it again.
 */
@Singleton
class DownloadManager @Inject constructor(
    private val dao: DownloadDao,
    private val sources: DownloadSources,
    private val scheduler: DownloadScheduler,
    private val storage: DownloadStorage,
    private val settings: DownloadSettings,
    private val time: TimeProvider,
) {
    fun observeAll(): Flow<List<DownloadEntity>> = dao.observeAll()

    /** The status of one group, as the buttons show it. */
    fun status(kind: String, targetId: String): Flow<DownloadStatus> =
        dao.observe(groupId(kind, targetId)).map { it.toStatus() }.distinctUntilChanged()

    fun usedBytes(): Flow<Long> = dao.observeUsedBytes()

    suspend fun start(kind: String, targetId: String, userInitiated: Boolean = true, auto: Boolean = false): StartResult {
        val id = groupId(kind, targetId)
        val existing = dao.get(id)
        if (existing != null && existing.state == DownloadState.COMPLETE && !existing.stale) return StartResult.AlreadyDownloaded
        if (existing != null && existing.state in RUNNING) return StartResult.AlreadyRunning
        val plan = when (val r = sources.plan(kind, targetId)) {
            is PlanResult.Ok -> r.plan
            PlanResult.Forbidden -> return StartResult.NotAllowed
            PlanResult.Unavailable, PlanResult.Gone -> return StartResult.Unavailable
        }
        return register(plan, existing, userInitiated, auto)
    }

    private suspend fun register(plan: DownloadPlan, existing: DownloadEntity?, userInitiated: Boolean, auto: Boolean): StartResult {
        val id = groupId(plan.kind, plan.targetId)
        val now = time.now()
        val s = settings.current()
        val present = dao.files(plan.files.map { fileKeyOf(it) }).associateBy { it.fileKey }
        val need = plan.files.filter { present[fileKeyOf(it)]?.state != DownloadFileState.DONE }.sumOf { it.size }
        StoragePolicy.check(need, dao.usedBytes(), dao.pendingBytes(), s.capBytes, storage.freeBytes())
            ?.let { return StartResult.NoRoom(it) }

        val files = plan.files.map {
            present[fileKeyOf(it)] ?: DownloadFileEntity(
                fileKey = fileKeyOf(it), kind = it.kind, ownerId = it.ownerId, fileId = it.fileId,
                path = storage.pathFor(it.kind, it.ownerId, it.fileId).path, urlPath = it.urlPath, size = it.size,
                mime = it.mime, needsAudioPrep = it.needsAudioPrep,
            )
        }
        val group = DownloadEntity(
            id = id, kind = plan.kind, targetId = plan.targetId, title = plan.title, subtitle = plan.subtitle,
            coverHash = plan.coverHash, state = DownloadState.QUEUED, skipped = plan.skipped,
            // An auto-download rule's group stays marked auto; a manual download of the same thing makes it the user's.
            auto = if (userInitiated && !auto) false else auto || existing?.auto == true,
            podcastId = plan.podcastId, contentHash = plan.signature, addedAt = existing?.addedAt ?: now,
        )
        // A manual download of something the user removed earlier lifts the tombstone.
        if (userInitiated) dao.deleteTombstone(id)
        val toFetch = dao.register(group, files, now)
        toFetch.forEach { scheduler.enqueue(it, userInitiated, s.wifiOnly, replace = false) }
        return StartResult.Started
    }

    /** Cancel: running files stop, finished files stay, the group waits as "Paused" until Resume. */
    suspend fun cancel(id: String) {
        val group = dao.get(id) ?: return
        if (group.state == DownloadState.COMPLETE) return
        dao.setState(id, DownloadState.PAUSED, note = "Cancelled")
        val unshared = dao.unsharedFilesOf(id).filter { it.state != DownloadFileState.DONE }
        unshared.forEach { scheduler.cancel(it.fileKey) }
        dao.setFileState(unshared.filter { it.state == DownloadFileState.ACTIVE }.map { it.fileKey }, DownloadFileState.QUEUED)
        dao.recompute(id, time.now())
    }

    /** Retry after an error, Resume after a cancel. */
    suspend fun retry(id: String) {
        val group = dao.get(id) ?: return
        if (group.state == DownloadState.COMPLETE) return
        val s = settings.current()
        dao.setState(id, DownloadState.QUEUED, null, null, null)
        dao.setError(id, null, null)
        val todo = dao.filesOf(id).filter { it.state != DownloadFileState.DONE }
        dao.setFileState(todo.map { it.fileKey }, DownloadFileState.QUEUED)
        todo.forEach { scheduler.enqueue(it.fileKey, userInitiated = true, wifiOnly = s.wifiOnly, replace = true) }
        dao.recompute(id, time.now())
    }

    /**
     * Removes a download and the files no other download lists. [byUser] true (a trash button) writes a tombstone for
     * an episode, Liked songs or a playlist so rules leave it removed; a rule's own cleanup passes false.
     */
    suspend fun remove(id: String, byUser: Boolean = true) {
        val group = dao.get(id) ?: return
        val unshared = dao.unsharedFilesOf(id)
        unshared.forEach {
            scheduler.cancel(it.fileKey)
            deleteFromDisk(it)
        }
        dao.deleteFiles(unshared.map { it.fileKey })
        dao.deleteGroup(id)
        if (byUser && (group.kind == DownloadKind.EPISODE || hasRule(group))) {
            dao.upsertTombstone(DownloadTombstoneEntity(id, group.podcastId, time.now()))
            group.podcastId?.let { dao.trimTombstones(it) }
        }
    }

    suspend fun removeAll() {
        scheduler.cancelAll()
        dao.all().forEach { remove(it.id, byUser = true) }
        // Anything left on disk (a part file, an orphan) goes too.
        storage.roots().forEach { it.deleteRecursively() }
    }

    /**
     * "Update download": fetch what the server added, drop what it removed (a file another download still lists stays),
     * keep the rest. Only the user asks for it.
     */
    suspend fun update(id: String, byRule: Boolean = false): StartResult {
        val group = dao.get(id) ?: return StartResult.Unavailable
        val plan = when (val r = sources.plan(group.kind, group.targetId)) {
            is PlanResult.Ok -> r.plan
            PlanResult.Forbidden -> return StartResult.NotAllowed
            PlanResult.Unavailable -> return StartResult.Unavailable
            PlanResult.Gone -> {
                dao.setGone(id, true)
                return StartResult.Unavailable
            }
        }
        val keep = plan.files.map { fileKeyOf(it) }.toSet()
        val dropped = dao.filesOf(id).filter { it.fileKey !in keep }
        val orphaned = dao.unsharedFilesOf(id).filter { it.fileKey !in keep }.map { it.fileKey }.toSet()
        dao.deleteMembers(id, dropped.map { it.fileKey })
        dropped.filter { it.fileKey in orphaned }.forEach {
            scheduler.cancel(it.fileKey)
            deleteFromDisk(it)
        }
        dao.deleteFiles(orphaned.toList())
        dao.setStale(id, false)
        dao.setGone(id, false)
        return register(plan, dao.get(id), userInitiated = !byRule, auto = byRule)
    }

    /** Asks whether the server's copy differs from the downloaded one (the Downloads screen does this when it opens, online). */
    suspend fun checkFreshness(id: String) {
        val group = dao.get(id) ?: return
        if (group.state != DownloadState.COMPLETE) return
        when (val r = sources.plan(group.kind, group.targetId)) {
            is PlanResult.Ok -> {
                dao.setGone(id, false)
                dao.setStale(id, r.plan.signature != group.contentHash)
            }
            PlanResult.Gone -> dao.setGone(id, true)
            else -> Unit
        }
    }

    /** Re-queues work for a file after the Wi-Fi setting changed (the constraint is fixed when work is queued). */
    suspend fun applyConstraints() {
        val s = settings.current()
        dao.unfinishedFiles().filter { it.state == DownloadFileState.QUEUED }.forEach {
            scheduler.enqueue(it.fileKey, userInitiated = true, wifiOnly = s.wifiOnly, replace = true)
        }
    }

    /**
     * Foreground housekeeping: unfinished files get their work back (a no-op when it is still queued), a finished file that
     * vanished from disk becomes an error the user can retry, and files nothing refers to are deleted.
     */
    suspend fun reconcile() {
        val s = settings.current()
        dao.unfinishedFiles().forEach { scheduler.enqueue(it.fileKey, userInitiated = false, wifiOnly = s.wifiOnly) }
        val now = time.now()
        val all = dao.all()
        val groupsToCheck = HashSet<String>()
        for (g in all.filter { it.state == DownloadState.COMPLETE }) {
            for (f in dao.filesOf(g.id)) {
                if (f.state == DownloadFileState.DONE && !File(f.path).isFile) {
                    dao.updateFile(f.fileKey, 0, 0, null, DownloadFileState.ERROR, "missing")
                    dao.groupsOf(f.fileKey).forEach {
                        dao.setError(it, DownloadMessages.of("missing"), "missing")
                        groupsToCheck += it
                    }
                }
            }
        }
        groupsToCheck.forEach { dao.recompute(it, now) }
        sweepOrphans()
    }

    private suspend fun sweepOrphans() {
        val live = HashSet<String>()
        // Every file a record points at (and its part file) is kept; the rest of the media folders is stray.
        for (g in dao.all()) for (f in dao.filesOf(g.id)) {
            live += f.path
            live += f.path + ".part"
        }
        for (root in storage.roots()) {
            root.walkBottomUp().forEach { f ->
                if (f.isFile && f.path !in live) f.delete()
                else if (f.isDirectory && f != root && f.list().isNullOrEmpty()) f.delete()
            }
        }
    }

    private suspend fun hasRule(group: DownloadEntity): Boolean = when (group.kind) {
        DownloadKind.LIKED -> dao.rule(AutoRuleKind.LIKED) != null
        DownloadKind.PLAYLIST -> dao.rule(AutoRuleKind.ruleId(AutoRuleKind.PLAYLIST, group.targetId)) != null
        else -> false
    }

    private fun deleteFromDisk(file: DownloadFileEntity) {
        val f = File(file.path)
        f.delete()
        DownloadStorage.partOf(f).delete()
        f.parentFile?.takeIf { file.kind == "book" && it.list().isNullOrEmpty() }?.delete()
    }

    private fun fileKeyOf(f: PlannedFile): String = when (f.kind) {
        "book" -> DownloadFileEntity.bookKey(f.ownerId, f.fileId.orEmpty())
        "track" -> DownloadFileEntity.trackKey(f.ownerId)
        else -> DownloadFileEntity.episodeKey(f.ownerId)
    }

    private companion object {
        val RUNNING = setOf(DownloadState.QUEUED, DownloadState.DOWNLOADING, DownloadState.PREPARING)
    }
}
