package com.woodarddigital.soundbucket.core.player

import android.net.Uri
import java.io.File

/**
 * What a stable `sb://` media URI points at. The player never holds a presigned URL as a media item's identity: the
 * URI stays the same for the life of the item, and the [PlaybackDataSource] turns it into a local file or a fresh URL
 * when ExoPlayer opens it. That is also the stream cache key.
 *
 * - `sb://track/<id>`
 * - `sb://book/<itemId>/<fileId>`
 * - `sb://episode/<id>`
 */
sealed interface MediaRef {
    val uri: Uri

    data class Track(val id: String) : MediaRef {
        override val uri: Uri get() = Uri.parse("$SCHEME://track/${Uri.encode(id)}")
    }

    data class BookFile(val itemId: String, val fileId: String) : MediaRef {
        override val uri: Uri get() = Uri.parse("$SCHEME://book/${Uri.encode(itemId)}/${Uri.encode(fileId)}")
    }

    data class Episode(val id: String) : MediaRef {
        override val uri: Uri get() = Uri.parse("$SCHEME://episode/${Uri.encode(id)}")
    }

    companion object {
        const val SCHEME = "sb"

        /** The book id of a whole-book label item (`sb://book/<itemId>`), which the media source factory expands to its files. */
        fun bookLabel(uri: Uri?): String? =
            if (uri != null && uri.scheme == SCHEME && uri.host == "book") uri.pathSegments.singleOrNull() else null

        /** The ref behind an `sb://` URI, or null for any other URI or a malformed one. */
        fun parse(uri: Uri?): MediaRef? {
            if (uri == null || uri.scheme != SCHEME) return null
            val kind = uri.host ?: return null
            val parts = uri.pathSegments
            return when (kind) {
                "track" -> parts.singleOrNull()?.let(::Track)
                "episode" -> parts.singleOrNull()?.let(::Episode)
                "book" -> if (parts.size == 2) BookFile(parts[0], parts[1]) else null
                else -> null
            }
        }
    }
}

/**
 * Where downloaded media lives ([DownloadsLocalMedia]). The player asks before it opens a URL: a returned file plays
 * offline, costs no radio time and is never copied into the stream cache.
 */
fun interface LocalMediaLookup {
    /** The complete downloaded file for [ref], or null when it has not been downloaded. */
    fun localFile(ref: MediaRef): File?
}

/** For tests and previews: nothing is downloaded. */
object EmptyLocalMediaLookup : LocalMediaLookup {
    override fun localFile(ref: MediaRef): File? = null
}

/** The downloads engine's files, looked up by what the `sb://` URI names. */
class DownloadsLocalMedia(private val files: com.woodarddigital.soundbucket.core.download.DownloadedFiles) : LocalMediaLookup {
    override fun localFile(ref: MediaRef): File? = when (ref) {
        is MediaRef.Track -> files.track(ref.id)
        is MediaRef.BookFile -> files.bookFile(ref.itemId, ref.fileId)
        is MediaRef.Episode -> files.episode(ref.id)
    }
}
