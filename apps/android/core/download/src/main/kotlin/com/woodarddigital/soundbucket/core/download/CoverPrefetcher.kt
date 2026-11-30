package com.woodarddigital.soundbucket.core.download

import android.content.Context
import coil3.ImageLoader
import coil3.request.CachePolicy
import coil3.request.ImageRequest
import com.woodarddigital.soundbucket.core.database.dao.CoverRef
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.core.network.coverUrl
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Keeps the art of a finished download in the image cache (A6): lists, the player, the notification and Android Auto can
 * then draw covers with no connection. The engine calls it once per group that just completed.
 */
fun interface CoverPrefetcher {
    suspend fun prefetch(covers: List<CoverRef>)

    companion object {
        val None = CoverPrefetcher { }
    }
}

/**
 * Loads each cover (thumb and full) through the app's Coil loader, which writes the response into its disk cache keyed on
 * the cover URL. The memory cache is skipped so a big download does not push out what is on screen.
 */
@Singleton
class CoilCoverPrefetcher @Inject constructor(
    @ApplicationContext private val context: Context,
    private val loader: ImageLoader,
) : CoverPrefetcher {
    override suspend fun prefetch(covers: List<CoverRef>) {
        for (c in covers) {
            for (size in CoverSize.entries) {
                val request = ImageRequest.Builder(context)
                    .data(coverUrl(c.id, c.hash, size))
                    .size(if (size == CoverSize.Thumb) THUMB_PX else FULL_PX)
                    .memoryCachePolicy(CachePolicy.DISABLED)
                    .diskCachePolicy(CachePolicy.ENABLED)
                    .build()
                // A cover that fails is skipped; the next one still gets its turn.
                loader.execute(request)
            }
        }
    }

    private companion object {
        const val THUMB_PX = 128
        const val FULL_PX = 512
    }
}
