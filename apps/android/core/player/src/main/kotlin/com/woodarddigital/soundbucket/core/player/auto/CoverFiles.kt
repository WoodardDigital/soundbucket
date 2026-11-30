package com.woodarddigital.soundbucket.core.player.auto

import java.io.File
import java.io.FileNotFoundException
import java.security.MessageDigest

/**
 * The files behind [CoverProvider]. A head unit opens a file descriptor, so each allowed cover is kept as a small JPEG
 * under `cacheDir/auto-covers`, named by a hash of what it is (never by anything the caller sent). [load] fetches the
 * bytes (in the app: through Coil, so its disk cache answers first and the bearer token is added for our origin only) and
 * returns null when the cover is not cached and cannot be fetched. Old files are trimmed to [maxFiles].
 */
class CoverFiles(
    private val dir: File,
    private val load: suspend (CoverRequest) -> ByteArray?,
    private val maxFiles: Int = MAX_FILES,
) {
    /** The cached file for [request], loading it first when needed. Throws [FileNotFoundException] when there is nothing to serve. */
    suspend fun fileFor(request: CoverRequest): File {
        dir.mkdirs()
        val file = File(dir, name(request))
        if (file.isFile && file.length() > 0) return file
        val bytes = load(request) ?: throw FileNotFoundException("cover not available")
        val tmp = File(dir, file.name + ".tmp")
        tmp.writeBytes(bytes)
        if (!tmp.renameTo(file)) {
            tmp.delete()
            throw FileNotFoundException("cover not written")
        }
        trim()
        return file
    }

    private fun trim() {
        val files = dir.listFiles { f -> f.isFile && f.name.endsWith(".jpg") } ?: return
        if (files.size <= maxFiles) return
        files.sortedBy { it.lastModified() }.take(files.size - maxFiles).forEach { it.delete() }
    }

    companion object {
        const val MAX_FILES = 400

        fun name(r: CoverRequest): String {
            val digest = MessageDigest.getInstance("SHA-256").digest("${r.size.wire}|${r.id}|${r.hash.orEmpty()}".toByteArray())
            return digest.joinToString("") { "%02x".format(it) } + ".jpg"
        }
    }
}
