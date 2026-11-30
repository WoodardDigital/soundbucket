package com.woodarddigital.soundbucket.core.upload

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import java.io.FileInputStream
import java.io.IOException
import java.io.InputStream
import com.woodarddigital.soundbucket.core.network.SourceReadException
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody
import okio.BufferedSink

/** Where upload bytes come from. The app reads content URIs; tests read memory. */
interface UploadSource {
    /** Name and size of what [uri] points at, or null when it can't be read any more. */
    fun describe(uri: String): PickedFile?

    /** A request body for bytes `[offset, offset + length)` of [uri] with a known length, never chunked. [onBytes] sees each write. */
    fun body(uri: String, offset: Long, length: Long, onBytes: (Long) -> Unit): RequestBody
}

/**
 * A request body that streams exactly [length] bytes from [open]. `contentLength()` is exact, so OkHttp sends a
 * `Content-Length` header and never `Transfer-Encoding: chunked`. A source that ends early fails the call
 * (the server would answer 400 `bad_part_size` anyway).
 *
 * `writeTo` runs on OkHttp's thread. Anything the source throws (an IOException, a `SecurityException` from a revoked
 * grant, a provider's `IllegalStateException`) leaves as a [SourceReadException], so the call fails with code
 * `source_unreadable` instead of looking like a network error or crashing the dispatcher thread. Errors writing to
 * [sink] are the network's and pass through unchanged.
 */
class SizedStreamBody(
    private val length: Long,
    private val onBytes: (Long) -> Unit = {},
    private val open: () -> InputStream,
) : RequestBody() {
    override fun contentType(): MediaType? = OCTET_STREAM

    override fun contentLength(): Long = length

    override fun isOneShot(): Boolean = false

    override fun writeTo(sink: BufferedSink) {
        val input = fromSource("open") { open() }
        try {
            val buffer = ByteArray(BUFFER)
            var remaining = length
            while (remaining > 0) {
                val n = fromSource("read") { input.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt()) }
                if (n < 0) throw SourceReadException("file ended $remaining bytes early")
                sink.write(buffer, 0, n)
                remaining -= n
                onBytes(n.toLong())
            }
        } finally {
            runCatching { input.close() }
        }
    }

    private inline fun <T> fromSource(what: String, block: () -> T): T = try {
        block()
    } catch (e: SourceReadException) {
        throw e
    } catch (e: Exception) {
        throw SourceReadException("couldn't $what the file: ${e.javaClass.simpleName}", e)
    }

    companion object {
        val OCTET_STREAM: MediaType = "application/octet-stream".toMediaType()
        private const val BUFFER = 64 * 1024
    }
}

/** Reads picked files through the content resolver (the Storage Access Framework). */
class ContentUriSource(private val context: Context) : UploadSource {
    private val resolver: ContentResolver get() = context.contentResolver

    override fun describe(uri: String): PickedFile? = try {
        val u = Uri.parse(uri)
        resolver.query(u, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (!c.moveToFirst()) return null
            val name = c.getString(0) ?: u.lastPathSegment ?: return null
            val size = if (c.isNull(1)) sizeByOpening(u) else c.getLong(1)
            PickedFile(uri, name, size)
        }
    } catch (_: Exception) {
        null
    }

    private fun sizeByOpening(u: Uri): Long = resolver.openAssetFileDescriptor(u, "r")?.use { it.length } ?: -1

    override fun body(uri: String, offset: Long, length: Long, onBytes: (Long) -> Unit): RequestBody =
        SizedStreamBody(length, onBytes) { openAt(Uri.parse(uri), offset) }

    /** Seeks when the file is a real file (most providers); otherwise skips the leading bytes. */
    private fun openAt(uri: Uri, offset: Long): InputStream {
        val afd = resolver.openAssetFileDescriptor(uri, "r") ?: throw IOException("can't open $uri")
        val stream = afd.createInputStream()
        try {
            val start = afd.startOffset + offset
            if (stream is FileInputStream) {
                stream.channel.position(start)
            } else {
                skipFully(stream, offset)
            }
        } catch (e: Exception) {
            stream.close()
            throw if (e is IOException) e else IOException(e)
        }
        return stream
    }

    private fun skipFully(stream: InputStream, count: Long) {
        var left = count
        while (left > 0) {
            val n = stream.skip(left)
            if (n <= 0) {
                if (stream.read() < 0) throw IOException("file ended while skipping")
                left--
            } else {
                left -= n
            }
        }
    }
}
