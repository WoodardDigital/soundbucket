package com.woodarddigital.soundbucket.core.download

import com.woodarddigital.soundbucket.core.data.SkipRepository
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Keeps an episode's skip segments with its download (YOUTUBE-ADSKIP-SPEC 6 and 7.3), so playing it offline still skips.
 * The engine calls it once per episode download that just completed.
 */
fun interface SegmentPrefetcher {
    suspend fun prefetch(episodeId: String)

    companion object {
        val None = SegmentPrefetcher { }
    }
}

/** Fetches the segments and records which file they belong to; the player only applies them to that copy. */
@Singleton
class RepositorySegmentPrefetcher @Inject constructor(private val skip: SkipRepository) : SegmentPrefetcher {
    override suspend fun prefetch(episodeId: String) {
        skip.recordDownload(episodeId)
    }
}
