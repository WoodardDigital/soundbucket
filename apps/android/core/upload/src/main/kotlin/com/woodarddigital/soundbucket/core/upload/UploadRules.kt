package com.woodarddigital.soundbucket.core.upload

/** A file the person picked: where to read it ([uri]), its [name] and its [size] in bytes. */
data class PickedFile(val uri: String, val name: String, val size: Long)

/** Client-side upload checks, the same as the web's `validate.ts` (the server stays authoritative). */
object UploadRules {
    val AUDIO_BOOK = listOf(".m4b", ".m4a", ".mp3", ".ogg", ".oga", ".opus", ".flac", ".aac")
    val AUDIO_MUSIC = listOf(".mp3", ".m4a", ".aac", ".flac", ".ogg", ".oga", ".opus", ".wav")
    val COVER = listOf(".jpg", ".jpeg", ".png", ".webp")

    /** The server's default `SB_UPLOAD_MAX_COVER_BYTES`; `GET /api/me` does not carry it. */
    const val DEFAULT_MAX_COVER_BYTES = 10L * 1024 * 1024

    fun extOf(name: String): String = name.lastIndexOf('.').let { if (it < 0) "" else name.substring(it).lowercase() }

    fun isCover(name: String): Boolean = extOf(name) in COVER

    fun audioExtensions(kind: String): List<String> = if (kind == "book") AUDIO_BOOK else AUDIO_MUSIC

    /** MIME types for the system picker. The picker filters by type, so audio plus images covers every allowed extension. */
    val PICKER_MIME_TYPES: Array<String> = arrayOf("audio/*", "image/*", "application/octet-stream")

    data class Limits(val maxFileBytes: Long, val maxFiles: Int, val maxCoverBytes: Long = DEFAULT_MAX_COVER_BYTES, val allowanceBytes: Long? = null)

    data class Validation(val perFile: List<String?>, val general: String?) {
        val ok: Boolean get() = general == null && perFile.isNotEmpty() && perFile.all { it == null }
    }

    fun validate(kind: String, files: List<PickedFile>, limits: Limits): Validation {
        var seenCover = false
        val perFile = files.map { f ->
            when {
                f.size <= 0 -> "This file is empty"
                isCover(f.name) -> when {
                    seenCover -> "Only one cover image per upload"
                    else -> {
                        seenCover = true
                        if (f.size > limits.maxCoverBytes) "Too large: limit is ${compactBytes(limits.maxCoverBytes)}" else null
                    }
                }
                extOf(f.name) !in audioExtensions(kind) -> if (kind == "book") "Not an audiobook file type" else "Not a music file type"
                f.size > limits.maxFileBytes -> "Too large: limit is ${compactBytes(limits.maxFileBytes)}"
                else -> null
            }
        }
        var general: String? = null
        if (files.size > limits.maxFiles) {
            general = "Too many files: the limit is ${limits.maxFiles} per upload."
        } else if (limits.allowanceBytes != null) {
            val total = files.sumOf { it.size }
            if (total > limits.allowanceBytes) {
                general = "Not enough storage allowance: these files need ${compactBytes(total)} and you have ${compactBytes(limits.allowanceBytes)} free."
            }
        }
        return Validation(perFile, general)
    }

    /** Chunk maths: [chunkBytes] always comes from the session. Parts are 1-based. */
    fun chunkCount(size: Long, chunkBytes: Long): Int =
        if (size <= 0 || chunkBytes <= 0) 0 else ((size + chunkBytes - 1) / chunkBytes).toInt()

    data class ChunkRange(val n: Int, val start: Long, val end: Long) {
        val length: Long get() = end - start
    }

    /** Byte range of part [n]; the last part is the remainder and may be short. */
    fun chunkRange(size: Long, chunkBytes: Long, n: Int): ChunkRange {
        val count = chunkCount(size, chunkBytes)
        require(n in 1..count) { "part $n out of range" }
        val start = (n - 1) * chunkBytes
        return ChunkRange(n, start, minOf(size, start + chunkBytes))
    }

    /** Part numbers still to send, ascending, given the parts the server already holds. */
    fun missingParts(count: Int, received: Collection<Int>?): List<Int> {
        val have = received?.toSet() ?: emptySet()
        return (1..count).filter { it !in have }
    }

    /** "My Book - Part 1.m4b" -> "My Book - Part 1"; a leading track number ("01 - Title") is dropped. */
    fun defaultTitle(fileName: String): String {
        val noExt = fileName.substringBeforeLast('.', fileName)
        return noExt.replace(Regex("^\\s*\\d{1,3}\\s*[-._)]*\\s*"), "").trim().ifEmpty { noExt }
    }

    private fun compactBytes(bytes: Long): String {
        val s = when {
            bytes >= 1_000_000_000 -> "%.1f GB".format(bytes / 1e9)
            bytes >= 1_000_000 -> "%.1f MB".format(bytes / 1e6)
            bytes >= 1_000 -> "%.1f kB".format(bytes / 1e3)
            else -> "$bytes B"
        }
        return s.replace(".0 ", " ")
    }
}

/** Per-file reject codes, as the web words them. */
fun rejectText(code: String?): String = when (code) {
    "unsupported_type" -> "This file type isn't supported here"
    "not_audio" -> "This doesn't look like an audio file"
    "not_image" -> "This doesn't look like an image"
    "unplayable_codec" -> "This audio format can't be played"
    "probe_failed" -> "The file couldn't be read"
    "size_mismatch", "incomplete" -> "The file didn't arrive completely"
    "destination_exists" -> "A file with this name is already in that folder"
    "duplicate_cover" -> "There is already a cover image for this folder"
    "ambiguous_cover" -> "The cover can't be matched to one album"
    "quota_exceeded" -> "Not enough storage allowance"
    "upload_forbidden" -> "You no longer have permission to upload here"
    "storage_error" -> "The storage service had a problem"
    else -> "This file couldn't be added"
}
