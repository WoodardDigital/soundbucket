package com.woodarddigital.soundbucket.core.player

import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.drm.DrmSessionManagerProvider
import androidx.media3.exoplayer.source.ConcatenatingMediaSource2
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import com.woodarddigital.soundbucket.core.model.ItemDetail
import java.util.concurrent.ConcurrentHashMap

/** The files of books that have been opened this run: `fileId` and length, in play order. */
class BookFilesCache {
    private val books = ConcurrentHashMap<String, List<Pair<String, Long>>>()

    fun put(d: ItemDetail) {
        books[d.id] = d.files.sortedBy { it.idx }.map { it.id to it.durationMs }
    }

    fun files(itemId: String): List<Pair<String, Long>>? = books[itemId]
}

/**
 * Builds a book's media source. A book travels through the session as one MediaItem (`sb://book/<itemId>`); this turns
 * it into a [ConcatenatingMediaSource2], one window with every file back to back, so ExoPlayer reports one position and
 * one duration for the whole book and seeks across files without the app knowing about them. Every other item goes to
 * the default factory.
 */
@UnstableApi
class SbMediaSourceFactory(
    private val delegate: MediaSource.Factory,
    private val files: BookFilesCache,
) : MediaSource.Factory {

    override fun setDrmSessionManagerProvider(provider: DrmSessionManagerProvider): MediaSource.Factory {
        delegate.setDrmSessionManagerProvider(provider)
        return this
    }

    override fun setLoadErrorHandlingPolicy(policy: LoadErrorHandlingPolicy): MediaSource.Factory {
        delegate.setLoadErrorHandlingPolicy(policy)
        return this
    }

    override fun getSupportedTypes(): IntArray = delegate.supportedTypes

    override fun createMediaSource(mediaItem: MediaItem): MediaSource {
        val bookId = MediaRef.bookLabel(mediaItem.localConfiguration?.uri)
        val list = bookId?.let(files::files)
        if (bookId == null || list == null) return delegate.createMediaSource(mediaItem)
        val b = ConcatenatingMediaSource2.Builder().setMediaItem(mediaItem).setMediaSourceFactory(delegate)
        list.forEachIndexed { i, (fileId, durationMs) ->
            val item = MediaItem.Builder().setMediaId(fileId).setUri(MediaRef.BookFile(bookId, fileId).uri).build()
            val last = i == list.lastIndex
            b.add(item, if (durationMs > 0) durationMs else if (last) C.TIME_UNSET else 1)
        }
        return b.build()
    }
}
