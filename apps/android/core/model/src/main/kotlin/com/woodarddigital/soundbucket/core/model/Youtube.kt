package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

// YouTube sources (YOUTUBE-ADSKIP-SPEC section 9, HTTP API in 9.10). The server routes are being built alongside this
// app, so every field beyond the ones the spec names is optional and unknown fields are ignored.

/** `GET /api/youtube/config`: the only thing the app needs is whether the feature is on. */
@Serializable
data class YoutubeConfig(val enabled: Boolean = false)

/** `POST /api/youtube/resolve` body. The server parses [input] (a channel or playlist URL, or `@handle`). */
@Serializable
data class YoutubeResolveRequest(val input: String)

/** What the input resolved to: [kind] is `channel` or `playlist`; [name] is the display name. Nothing is downloaded. */
@Serializable
data class YoutubeResolved(
    val kind: String,
    val id: String,
    val displayName: String = "",
    val cover: String? = null,
)

/** The per-source options of 9.9. [skipShorts] is on by default; [maxMinutes] null means no limit. */
@Serializable
data class YoutubeOptions(
    val audioOnly: Boolean = true,
    val maxMinutes: Int? = null,
    val skipShorts: Boolean = true,
    val backfill: Int = DEFAULT_BACKFILL,
) {
    companion object {
        const val DEFAULT_BACKFILL = 10
        const val MAX_BACKFILL = 50
    }
}

@Serializable
data class YoutubeSourceBody(
    val type: String = "youtube",
    val kind: String,
    val id: String,
    val options: YoutubeOptions = YoutubeOptions(),
)

/** `POST /api/podcasts` for a YouTube source: the same route as an RSS feed, with `source` in place of `feedUrl`. */
@Serializable
data class YoutubePodcastCreateRequest(
    val libraryId: String,
    val source: YoutubeSourceBody,
    val storageMode: String = "preserve",
    val retention: Retention? = null,
)

/** The answer to creating a show: only the id is promised. The show itself is read when its page opens. */
@Serializable
data class YoutubeCreated(val id: String)

/** `PodcastDetail.youtube`: set for shows added from YouTube. */
@Serializable
data class YoutubeSourceInfo(val kind: String = "channel", val id: String = "", val options: YoutubeOptions = YoutubeOptions())
