package com.woodarddigital.soundbucket.core.download

import com.woodarddigital.soundbucket.core.network.PLACEHOLDER_HOST
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

/** What to fetch and where to put it. [etag] is the validator stored from the first response (raw, with quotes). */
data class FileSpec(val urlPath: String, val dest: File, val expectedSize: Long, val etag: String?)

/** How a download attempt ended. */
sealed interface FetchOutcome {
    data class Done(val size: Long, val etag: String?) : FetchOutcome

    /** Try again later: after [afterSec] when the server said so (429 `Retry-After`), else on the worker's own backoff. */
    data class Retry(val code: String, val afterSec: Int? = null) : FetchOutcome

    /** 409 `stale_item`: the file changed in the bucket since the last scan. */
    data object Stale : FetchOutcome

    /** 403 `download_forbidden`: the account may not download here. */
    data object Forbidden : FetchOutcome

    /** 404: the server no longer has it. */
    data object Gone : FetchOutcome

    /** 400/422/5xx-less dead ends: [code] is the server's error code or one of ours (`mismatch`, `no_space`). */
    data class Failed(val code: String, val message: String? = null) : FetchOutcome
}

/** Progress callbacks of one attempt. */
interface FetchListener {
    /** Called once per response that carries a validator (a 200 or 206). */
    suspend fun onEtag(etag: String) {}

    /** Called every ~256 KiB with the bytes on disk for this file. */
    suspend fun onProgress(bytesDone: Long, totalBytes: Long) {}
}

/**
 * Downloads one whole file with resume. [client] is the app's own client without error mapping (a 4xx must stay a
 * status here), so the origin-scoped bearer interceptor adds the token and a request to the placeholder host reaches
 * the configured server.
 *
 * Resume rules (docs/API.md "Range requests"):
 * - A `.part` file smaller than the expected size is continued with `Range: bytes=<n>-` and `If-Range: <etag>`. With no
 *   stored validator the part is discarded: appending without one could splice two versions of a file together.
 * - A `206` whose `Content-Range` starts where we asked appends. A `200` (the validator no longer matches, or ranges are
 *   not supported) or a wrong start truncates the part and writes from byte 0. A `416` deletes the part and starts over.
 * - Fewer bytes than promised keeps the part and retries; more deletes it and fails (`mismatch`).
 */
class FileDownloader(private val client: OkHttpClient) {

    suspend fun download(spec: FileSpec, listener: FetchListener = object : FetchListener {}): FetchOutcome =
        withContext(Dispatchers.IO) { loop(spec, listener) }

    private suspend fun loop(spec: FileSpec, listener: FetchListener): FetchOutcome {
        spec.dest.parentFile?.mkdirs()
        val part = DownloadStorage.partOf(spec.dest)
        var restarted = false
        while (true) {
            currentCoroutineContext().ensureActive()
            val existing = if (part.isFile) part.length() else 0L
            var from = existing
            if (spec.expectedSize > 0 && existing == spec.expectedSize) return finish(part, spec.dest, existing, spec.etag)
            if (existing > 0 && (spec.etag == null || (spec.expectedSize > 0 && existing > spec.expectedSize))) {
                part.delete()
                from = 0
            }
            when (val r = attempt(spec, part, from, listener)) {
                is Attempt.Restart -> {
                    part.delete()
                    // One clean restart per call; a second wrong answer is a real problem, not a resume quirk.
                    if (restarted) return FetchOutcome.Retry("bad_range")
                    restarted = true
                }
                is Attempt.Over -> return r.outcome
            }
        }
    }

    private sealed interface Attempt {
        data object Restart : Attempt
        data class Over(val outcome: FetchOutcome) : Attempt
    }

    private suspend fun attempt(spec: FileSpec, part: File, from: Long, listener: FetchListener): Attempt {
        val builder = Request.Builder().url("https://$PLACEHOLDER_HOST${spec.urlPath}")
        if (from > 0) {
            builder.header("Range", "bytes=$from-")
            spec.etag?.let { builder.header("If-Range", it) }
        }
        val call = client.newCall(builder.build())
        // Cancelling the coroutine closes the socket, which ends a blocking read at once.
        return coroutineScope {
            val watcher = launch {
                try {
                    awaitCancellation()
                } finally {
                    call.cancel()
                }
            }
            try {
                val response = try {
                    call.execute()
                } catch (e: IOException) {
                    ensureActive()
                    return@coroutineScope Attempt.Over(FetchOutcome.Retry("network"))
                }
                response.use { read(it, spec, part, from, listener) }
            } finally {
                watcher.cancel()
            }
        }
    }

    private suspend fun read(res: Response, spec: FileSpec, part: File, from: Long, listener: FetchListener): Attempt {
        when (res.code) {
            200, 206 -> Unit
            416 -> return Attempt.Restart
            401 -> return Attempt.Over(FetchOutcome.Failed("unauthorized", "Sign in again to continue"))
            403 -> return Attempt.Over(
                if (errorCode(res) == "download_forbidden") FetchOutcome.Forbidden else FetchOutcome.Failed("forbidden"),
            )
            404 -> return Attempt.Over(FetchOutcome.Gone)
            409 -> return Attempt.Over(
                when (val code = errorCode(res)) {
                    "stale_item" -> FetchOutcome.Stale
                    // A YouTube episode with no copy yet: say which state, and do not retry on our own.
                    "youtube_not_ready" -> FetchOutcome.Failed(youtubeNotReadyCode(res) ?: code)
                    else -> FetchOutcome.Failed("conflict")
                },
            )
            429 -> return Attempt.Over(
                FetchOutcome.Retry(errorCode(res) ?: "too_many_downloads", res.header("Retry-After")?.trim()?.toIntOrNull()?.coerceAtLeast(1) ?: 5),
            )
            in 500..599 -> return Attempt.Over(FetchOutcome.Retry("server_error", res.header("Retry-After")?.trim()?.toIntOrNull()))
            else -> return Attempt.Over(FetchOutcome.Failed(errorCode(res) ?: "http_${res.code}"))
        }
        val body = res.body
        val etag = res.header("ETag")
        if (etag != null) listener.onEtag(etag)

        val total: Long
        val append: Boolean
        if (res.code == 206) {
            val range = parseContentRange(res.header("Content-Range")) ?: return Attempt.Restart
            if (range.start != from) return Attempt.Restart
            total = range.total ?: spec.expectedSize
            append = true
        } else {
            // 200: the whole file, whatever we asked for.
            total = body.contentLength().takeIf { it >= 0 } ?: spec.expectedSize
            append = false
        }

        var written = if (append) from else 0L
        try {
            FileOutputStream(part, append).use { out ->
                if (!append) out.channel.truncate(0)
                val source = body.source()
                val buf = ByteArray(64 * 1024)
                var sinceReport = 0L
                while (true) {
                    val n = source.read(buf)
                    if (n < 0) break
                    out.write(buf, 0, n)
                    written += n
                    sinceReport += n
                    if (sinceReport >= PROGRESS_STEP) {
                        sinceReport = 0
                        currentCoroutineContext().ensureActive()
                        listener.onProgress(written, total)
                    }
                }
            }
        } catch (e: IOException) {
            currentCoroutineContext().ensureActive()
            return if (isDiskFull(e)) Attempt.Over(FetchOutcome.Failed("no_space", "Not enough space"))
            else Attempt.Over(FetchOutcome.Retry("connection_lost"))
        }
        listener.onProgress(written, total)
        if (total > 0 && written < total) return Attempt.Over(FetchOutcome.Retry("connection_lost"))
        if (total > 0 && written > total) {
            part.delete()
            return Attempt.Over(FetchOutcome.Failed("mismatch", "The file did not match its size"))
        }
        return Attempt.Over(finish(part, spec.dest, written, etag ?: spec.etag))
    }

    private fun finish(part: File, dest: File, size: Long, etag: String?): FetchOutcome {
        if (dest.exists()) dest.delete()
        if (!part.renameTo(dest)) {
            try {
                part.copyTo(dest, overwrite = true)
                part.delete()
            } catch (e: IOException) {
                return if (isDiskFull(e)) FetchOutcome.Failed("no_space", "Not enough space") else FetchOutcome.Retry("connection_lost")
            }
        }
        return FetchOutcome.Done(size, etag)
    }

    private fun youtubeNotReadyCode(res: Response): String? = runCatching {
        val text = res.peekBody(8192).string()
        Regex("\"state\"\\s*:\\s*\"([^\"]+)\"").find(text)?.groupValues?.get(1)?.let { "youtube_$it" }
    }.getOrNull()

    private fun errorCode(res: Response): String? = runCatching {
        val text = res.peekBody(8192).string()
        Regex("\"code\"\\s*:\\s*\"([^\"]+)\"").find(text)?.groupValues?.get(1)
    }.getOrNull()

    private fun isDiskFull(e: IOException): Boolean =
        e.message?.contains("ENOSPC", ignoreCase = true) == true || e.message?.contains("No space left", ignoreCase = true) == true

    internal data class ContentRange(val start: Long, val end: Long, val total: Long?)

    internal companion object {
        const val PROGRESS_STEP = 256L * 1024

        fun parseContentRange(header: String?): ContentRange? {
            val m = Regex("^bytes (\\d+)-(\\d+)/(\\d+|\\*)$").find(header?.trim().orEmpty()) ?: return null
            return ContentRange(m.groupValues[1].toLong(), m.groupValues[2].toLong(), m.groupValues[3].toLongOrNull())
        }
    }
}
