package com.woodarddigital.soundbucket.core.upload

import com.woodarddigital.soundbucket.core.model.UploadFile
import com.woodarddigital.soundbucket.core.model.UploadSession
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.PartFailure
import com.woodarddigital.soundbucket.core.network.SourceReadException
import com.woodarddigital.soundbucket.core.network.UploadsApi
import com.woodarddigital.soundbucket.core.network.managementMessage
import com.woodarddigital.soundbucket.core.network.partFailure
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

/**
 * Sends one upload session. Everything the screen shows comes from [tracker]; everything it needs to carry on after the
 * app was closed comes from the manifest and `GET /api/uploads/:id` (the resume call), so a run is the same whether it
 * is the first or the tenth.
 *
 * Parts go one at a time, in order: that is what Google Drive libraries require (`maxParallelParts: 1`), and one stream
 * at a time keeps the radio and the battery calm. Every part is a [SizedStreamBody], so the request has an exact
 * `Content-Length` and is never chunked (the server answers 400 `bad_part_size` otherwise).
 */
class UploadEngine(
    private val api: UploadsApi,
    private val source: UploadSource,
    private val store: UploadManifestStore,
    private val tracker: UploadTracker,
    private val sleep: suspend (Long) -> Unit = { delay(it) },
) {
    suspend fun run(sessionId: String): UploadOutcome {
        val manifest = store.load(sessionId)
        val label = manifest?.label ?: "Upload"
        tracker.update(sessionId, label) { it.copy(phase = RunPhase.Waiting, message = null, failedFiles = emptyMap()) }
        var session = try {
            api.upload(sessionId).upload
        } catch (e: ApiException) {
            return handleLoadFailure(sessionId, e)
        }
        if (session.status == "completing") return finish(session, label)
        if (!session.isOpen) {
            store.delete(sessionId)
            tracker.update(sessionId, label) { it.copy(phase = RunPhase.Done) }
            return UploadOutcome.Done(session)
        }
        if (manifest == null) {
            tracker.update(sessionId, label) { it.copy(phase = RunPhase.Problem, message = "Choose the files again to carry on.") }
            return UploadOutcome.Failed("manifest_missing")
        }

        val total = session.files.filter { it.needsBytes }.sumOf { it.size }
        var confirmed = session.files.filter { it.needsBytes }.sumOf { receivedBytes(it, session.chunkBytes) }
        var inFlight = 0L
        fun publish(name: String?) = tracker.update(sessionId, label) {
            it.copy(phase = RunPhase.Sending, totalBytes = total, sentBytes = (confirmed + inFlight).coerceAtMost(total), fileName = name)
        }
        publish(null)

        val failed = LinkedHashMap<String, String>()
        for (file in session.files.filter { it.needsBytes }) {
            val entry = manifest.files.firstOrNull { it.fileId == file.id }
            val info = entry?.let { source.describe(it.uri) }
            if (entry == null || info == null || info.size != file.size) {
                failed[file.id] = "This file moved or changed. Choose it again."
                continue
            }
            var refetches = 0
            var current = file
            partLoop@ while (true) {
                val parts = UploadRules.missingParts(current.chunkCount, current.receivedParts)
                if (parts.isEmpty()) break
                for (n in parts) {
                    val range = UploadRules.chunkRange(current.size, session.chunkBytes, n)
                    var attempts = 0
                    var waits = 0
                    while (true) {
                        inFlight = 0
                        publish(current.name)
                        try {
                            val body = source.body(entry.uri, range.start, range.length) { b ->
                                inFlight += b
                                publish(current.name)
                            }
                            api.putPart(sessionId, current.id, n, body)
                            confirmed += range.length
                            inFlight = 0
                            current = current.copy(receivedParts = (current.receivedParts.orEmpty() + n).distinct())
                            break
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: ApiException) {
                            inFlight = 0
                            when (e.partFailure()) {
                                PartFailure.Retry -> {
                                    if (++attempts > MAX_PART_RETRIES) return paused(sessionId, label, e)
                                    sleep(BACKOFF_MS shl (attempts - 1))
                                }
                                PartFailure.Wait -> {
                                    // 429 after 429: stop holding the radio and let WorkManager's backoff take over.
                                    if (++waits > MAX_WAITS) return paused(sessionId, label, e)
                                    sleep((e.retryAfterSec ?: 5).coerceAtMost(MAX_WAIT_SEC) * 1000L)
                                }
                                PartFailure.Refetch -> {
                                    if (++refetches > MAX_REFETCHES) {
                                        failed[current.id] = e.managementMessage()
                                        break@partLoop
                                    }
                                    // Re-reading the session can fail like any call: its retries count against the part's.
                                    var fresh: UploadSession? = null
                                    while (fresh == null) {
                                        try {
                                            fresh = api.upload(sessionId).upload
                                        } catch (c: CancellationException) {
                                            throw c
                                        } catch (re: ApiException) {
                                            when {
                                                re.status == 401 -> return signIn(sessionId, label)
                                                re.status == 404 -> return handleLoadFailure(sessionId, re)
                                                re.isNetwork || re.status == 408 || re.status == 429 || re.status >= 500 -> {
                                                    if (++attempts > MAX_PART_RETRIES) return paused(sessionId, label, re)
                                                    sleep(re.retryAfterSec?.let { it.coerceAtMost(MAX_WAIT_SEC) * 1000L } ?: (BACKOFF_MS shl (attempts - 1)))
                                                }
                                                else -> {
                                                    tracker.update(sessionId, label) { it.copy(phase = RunPhase.Problem, message = re.managementMessage()) }
                                                    return UploadOutcome.Failed(re.code)
                                                }
                                            }
                                        }
                                    }
                                    session = fresh
                                    current = session.files.firstOrNull { it.id == current.id } ?: break@partLoop
                                    confirmed = session.files.filter { it.needsBytes }.sumOf { receivedBytes(it, session.chunkBytes) }
                                    continue@partLoop
                                }
                                PartFailure.SignIn -> return signIn(sessionId, label)
                                PartFailure.Fatal -> {
                                    tracker.update(sessionId, label) { it.copy(phase = RunPhase.Problem, message = e.managementMessage()) }
                                    return UploadOutcome.Failed(e.code)
                                }
                                PartFailure.FileFailed -> {
                                    // Includes source_unreadable: the file moved, shrank or its read grant is gone.
                                    failed[current.id] = e.managementMessage()
                                    break@partLoop
                                }
                            }
                        } catch (e: SourceReadException) {
                            // The same, when the body was read outside OkHttp's error mapping.
                            inFlight = 0
                            failed[current.id] = "The file couldn't be read. Choose it again."
                            break@partLoop
                        }
                    }
                }
                break
            }
        }

        if (failed.isNotEmpty()) {
            tracker.update(sessionId, label) {
                it.copy(phase = RunPhase.Problem, failedFiles = failed, message = "Some files weren't sent.")
            }
            return UploadOutcome.Incomplete(failed)
        }
        return try {
            session = api.complete(sessionId).upload
            finish(session, label)
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            when {
                e.status == 409 && e.code == "upload_closed" -> finish(session, label)
                e.status == 401 -> UploadOutcome.SignIn
                e.isNetwork || e.status >= 500 -> paused(sessionId, label, e)
                else -> {
                    tracker.update(sessionId, label) { it.copy(phase = RunPhase.Problem, message = e.managementMessage()) }
                    UploadOutcome.Failed(e.code)
                }
            }
        }
    }

    /**
     * After `complete`: the server commits and scans in the background. Polls on the web's schedule (2 s x5, then 5 s),
     * at most [MAX_POLLS] times for the upload as a whole: the count is kept in the manifest, so WorkManager retries and
     * app restarts do not start it over. When it runs out the phone stops following the upload (resuming it by hand starts a fresh count).
     */
    private suspend fun finish(start: UploadSession, label: String): UploadOutcome {
        var session = start
        tracker.update(session.id, label) { it.copy(phase = RunPhase.Checking, message = null) }
        var manifest = store.load(session.id)
        var polls = manifest?.checkPolls ?: 0
        while (!(session.isTerminal && session.scan != "pending" && session.scan != "running")) {
            if (polls >= MAX_POLLS) {
                tracker.update(session.id, label) { it.copy(phase = RunPhase.Problem, message = STILL_CHECKING) }
                return UploadOutcome.Failed("still_checking")
            }
            polls++
            manifest = manifest?.copy(checkPolls = polls)?.also(store::save)
            sleep(if (polls <= 5) 2_000L else 5_000L)
            session = try {
                api.upload(session.id).upload
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (e.status == 404) break
                if (e.status == 401) return UploadOutcome.SignIn
                continue
            }
        }
        store.delete(session.id)
        tracker.update(session.id, label) { it.copy(phase = RunPhase.Done, message = null) }
        return UploadOutcome.Done(session)
    }

    private fun handleLoadFailure(sessionId: String, e: ApiException): UploadOutcome = when {
        e.status == 404 -> {
            store.delete(sessionId)
            tracker.update(sessionId) { it.copy(phase = RunPhase.Problem, message = "This upload is no longer on the server.") }
            UploadOutcome.Failed("not_found")
        }
        e.status == 401 -> UploadOutcome.SignIn
        else -> {
            tracker.update(sessionId) { it.copy(phase = RunPhase.Paused, message = "Waiting for a connection.") }
            UploadOutcome.Retry
        }
    }

    private fun signIn(sessionId: String, label: String): UploadOutcome {
        tracker.update(sessionId, label) { it.copy(phase = RunPhase.Paused, message = "Sign in to carry on.") }
        return UploadOutcome.SignIn
    }

    private fun paused(sessionId: String, label: String, e: ApiException?): UploadOutcome {
        tracker.update(sessionId, label) { it.copy(phase = RunPhase.Paused, message = pausedMessage(e)) }
        return UploadOutcome.Retry
    }

    /** Bytes the server already has of a file that still needs some. */
    private fun receivedBytes(file: UploadFile, chunkBytes: Long): Long {
        val parts = file.receivedParts.orEmpty()
        if (parts.isEmpty()) return 0
        return parts.sumOf { n -> runCatching { UploadRules.chunkRange(file.size, chunkBytes, n).length }.getOrDefault(0) }
    }

    companion object {
        const val MAX_PART_RETRIES = 3
        const val BACKOFF_MS = 1_000L
        const val MAX_REFETCHES = 3
        const val MAX_POLLS = 60

        /** 429s in a row on one part before the run pauses (WorkManager's backoff takes over). */
        const val MAX_WAITS = 5

        /** The longest one `Retry-After` is slept inside a run; a longer one is better spent paused. */
        const val MAX_WAIT_SEC = 60

        fun pausedMessage(e: ApiException?): String =
            if (e == null || e.isNetwork) "Paused, waiting for a connection." else e.managementMessage()

        const val STILL_CHECKING = "The server is still checking these files. They show up in the library when it's done."
    }
}
