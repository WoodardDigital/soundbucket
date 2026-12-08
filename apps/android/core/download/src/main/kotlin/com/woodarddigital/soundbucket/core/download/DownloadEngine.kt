package com.woodarddigital.soundbucket.core.download

import com.woodarddigital.soundbucket.core.data.SyncTrigger
import com.woodarddigital.soundbucket.core.data.TimeProvider
import com.woodarddigital.soundbucket.core.database.dao.CoverRef
import com.woodarddigital.soundbucket.core.database.dao.DownloadDao
import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileState
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import java.io.File
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext

/** How a file's run ended, for the worker. */
sealed interface RunResult {
    data object Success : RunResult

    /** Ask WorkManager to run it again with backoff. */
    data object Retry : RunResult

    /** Recorded as an error on the file and its groups; the user can retry. */
    data object Failure : RunResult
}

/**
 * At most [max] files download at once: the server's `SB_DOWNLOAD_MAX_PER_USER` is 2 unless its admin raised it. This
 * client uses the foreground bucket only and never `?bg=1` (up to 6): a phone on a metered or flaky link gains little from
 * more connections, and two streams already fill a Wi-Fi link.
 */
class DownloadGate(max: Int = MAX_CONCURRENT) {
    private val permits = Semaphore(max)
    suspend fun <T> withSlot(block: suspend () -> T): T = permits.withPermit { block() }

    companion object {
        const val MAX_CONCURRENT = 2
    }
}

/** Waits [ms]; a seam so a test does not sleep through a `Retry-After`. */
fun interface Sleeper {
    suspend fun sleep(ms: Long)
}

/** Posts a finished-with-error download to `POST /api/client-errors` (kind `download`). */
fun interface DownloadErrorReporter {
    fun report(target: String, code: String, via: String)
}

/**
 * Runs one file: waits for a slot, asks the server to extract audio first when a video episode needs it, downloads with
 * resume, and keeps the file's and its groups' rows in step. WorkManager supplies the retry and the constraints; this
 * class supplies the rules.
 */
@Singleton
class DownloadEngine @Inject constructor(
    private val dao: DownloadDao,
    private val downloader: FileDownloader,
    private val preparer: AudioPreparer,
    private val gate: DownloadGate,
    private val storage: DownloadStorage,
    private val sync: SyncTrigger,
    private val reporter: DownloadErrorReporter,
    private val time: TimeProvider,
    private val sleeper: Sleeper,
    private val covers: CoverPrefetcher = CoverPrefetcher.None,
    private val segments: SegmentPrefetcher = SegmentPrefetcher.None,
) {
    /** [attempt] is WorkManager's run count (0 on the first run). */
    suspend fun runFile(fileKey: String, attempt: Int): RunResult {
        val file = dao.file(fileKey) ?: return RunResult.Success
        val groups = dao.groupsOf(fileKey)
        if (groups.isEmpty()) {
            // Nothing lists this file any more (its group was removed while the work waited).
            dao.deleteFiles(listOf(fileKey))
            File(file.path).delete()
            File(DownloadStorage.partOf(File(file.path)).path).delete()
            return RunResult.Success
        }
        if (file.state == DownloadFileState.DONE && File(file.path).isFile) return RunResult.Success

        val dest = File(file.path)
        val have = DownloadStorage.partOf(dest).takeIf { it.isFile }?.length() ?: 0L
        val remaining = if (file.size > 0) (file.size - have).coerceAtLeast(0) else 0L
        if (remaining > 0 && storage.freeBytes() - StoragePolicy.DISK_RESERVE_BYTES < remaining) {
            return fail(file, groups, "no_space")
        }

        return try {
            gate.withSlot { run(file, groups, dest, attempt) }
        } catch (e: CancellationException) {
            // Cancelled (the user, or WorkManager stopping the worker): the part stays so a later run resumes it.
            withContext(NonCancellable) {
                dao.file(fileKey)?.takeIf { it.state == DownloadFileState.ACTIVE }?.let {
                    dao.updateFile(it.fileKey, partBytes(dest), 0, null, DownloadFileState.QUEUED, null, it.attempts)
                }
                recompute(groups)
            }
            throw e
        }
    }

    private suspend fun run(file: DownloadFileEntity, groups: List<String>, dest: File, attempt: Int): RunResult {
        dao.updateFile(file.fileKey, partBytes(dest), 0, null, DownloadFileState.ACTIVE, null, attempt)
        recompute(groups)

        if (file.needsAudioPrep) {
            when (val p = preparer.prepare(file.ownerId)) {
                is PrepareResult.Ready -> Unit
                is PrepareResult.Preparing -> {
                    if (attempt >= MAX_PREPARE_RUNS) return fail(file, groups, "audio_not_ready")
                    park(file, groups, DownloadState.PREPARING, "Preparing audio")
                    return RunResult.Retry
                }
                is PrepareResult.Failed -> return fail(file, groups, p.reason)
                PrepareResult.Forbidden -> return fail(file, groups, "download_forbidden")
                PrepareResult.Gone -> return fail(file, groups, "gone")
                is PrepareResult.Retry -> return retry(file, groups, attempt)
            }
        }

        var waits = 0
        var etag = file.etag
        while (true) {
            val listener = progressListener(file.fileKey, groups) { etag = it }
            val outcome = downloader.download(FileSpec(file.urlPath, dest, file.size, file.etag ?: etag), listener)
            when (outcome) {
                is FetchOutcome.Done -> {
                    dao.updateFile(file.fileKey, outcome.size, outcome.size, outcome.etag ?: etag, DownloadFileState.DONE, null, 0)
                    val before = groups.associateWith { dao.get(it)?.state }
                    recompute(groups)
                    val landed = groups.filter { id -> dao.get(id)?.state == DownloadState.COMPLETE && before[id] != DownloadState.COMPLETE }
                    val completed = landed.isNotEmpty()
                    // Covers of what just landed go into the image cache, so lists, the player and Android Auto show art offline.
                    for (id in landed) prefetchCovers(id)
                    for (id in landed) prefetchSegments(id)
                    // Progress made while offline goes up as soon as a group lands; the sync is a unique, constrained job.
                    if (completed) sync.request()
                    return RunResult.Success
                }
                is FetchOutcome.Retry -> {
                    val after = outcome.afterSec
                    // A 429 says when to come back. A short wait is worth keeping the slot's place for; a long one is not.
                    if (after != null && after <= MAX_INLINE_WAIT_SEC && waits < MAX_INLINE_WAITS) {
                        waits++
                        sleeper.sleep(after * 1000L)
                        continue
                    }
                    return retry(file, groups, attempt, outcome.code)
                }
                FetchOutcome.Stale -> return fail(file, groups, "stale_item", stale = true)
                FetchOutcome.Forbidden -> return fail(file, groups, "download_forbidden")
                FetchOutcome.Gone -> return fail(file, groups, "gone", gone = true)
                is FetchOutcome.Failed -> return fail(file, groups, outcome.code)
            }
        }
    }

    /** An episode that landed keeps its skip segments, so it skips offline. A failure (no network) never fails the download. */
    private suspend fun prefetchSegments(groupId: String) {
        try {
            val g = dao.get(groupId) ?: return
            if (g.kind == DownloadKind.EPISODE) segments.prefetch(g.targetId)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
        }
    }

    private suspend fun prefetchCovers(groupId: String) {
        try {
            val g = dao.get(groupId) ?: return
            val own = CoverRef(if (g.kind == DownloadKind.EPISODE) g.podcastId ?: g.targetId else g.targetId, g.coverHash)
            val refs = (listOf(own) + dao.trackCoversOf(groupId)).distinct().take(MAX_COVERS)
            covers.prefetch(refs)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // Art is a nicety; a failure never fails the download.
        }
    }

    private fun partBytes(dest: File): Long = DownloadStorage.partOf(dest).takeIf { it.isFile }?.length() ?: 0L

    private fun progressListener(fileKey: String, groups: List<String>, captured: (String) -> Unit) = object : FetchListener {
        private var lastWrite = 0L

        override suspend fun onEtag(etag: String) {
            captured(etag)
            // Stored at once, so a resume after a kill can send If-Range.
            dao.file(fileKey)?.let { dao.updateFile(fileKey, it.bytesDone, 0, etag, it.state, null, it.attempts) }
        }

        override suspend fun onProgress(bytesDone: Long, totalBytes: Long) {
            val now = time.now()
            if (now - lastWrite < PROGRESS_WRITE_MS && bytesDone != totalBytes) return
            lastWrite = now
            dao.updateFile(fileKey, bytesDone, totalBytes, null, DownloadFileState.ACTIVE, null, 0)
            recompute(groups)
        }
    }

    private suspend fun retry(file: DownloadFileEntity, groups: List<String>, attempt: Int, code: String? = null): RunResult {
        if (attempt >= MAX_RUNS) return fail(file, groups, code ?: "network")
        dao.updateFile(file.fileKey, partBytes(File(file.path)), 0, null, DownloadFileState.QUEUED, code, attempt + 1)
        recompute(groups)
        return RunResult.Retry
    }

    private suspend fun park(file: DownloadFileEntity, groups: List<String>, state: String, note: String) {
        dao.updateFile(file.fileKey, partBytes(File(file.path)), 0, null, DownloadFileState.QUEUED, null, file.attempts + 1)
        groups.forEach { dao.setState(it, state, note = note) }
    }

    private suspend fun fail(
        file: DownloadFileEntity,
        groups: List<String>,
        code: String,
        stale: Boolean = false,
        gone: Boolean = false,
    ): RunResult {
        dao.updateFile(file.fileKey, partBytes(File(file.path)), 0, null, DownloadFileState.ERROR, code, file.attempts)
        for (id in groups) {
            dao.setError(id, DownloadMessages.of(code), code)
            if (stale) dao.setStale(id, true)
            if (gone) dao.setGone(id, true)
        }
        recompute(groups)
        if (code != "no_space" && code != "storage_cap") {
            runCatching { reporter.report(file.kind, code, "worker") }
        }
        return RunResult.Failure
    }

    private suspend fun recompute(groups: List<String>) {
        val now = time.now()
        groups.forEach { dao.recompute(it, now) }
    }

    companion object {
        const val MAX_RUNS = 6
        const val MAX_PREPARE_RUNS = 12
        const val MAX_INLINE_WAITS = 3
        const val MAX_INLINE_WAIT_SEC = 60
        const val PROGRESS_WRITE_MS = 500L
        const val MAX_COVERS = 120
    }
}

/** The default [Sleeper]. */
object CoroutineSleeper : Sleeper {
    override suspend fun sleep(ms: Long) = delay(ms)
}
