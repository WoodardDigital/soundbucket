package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.data.OutboxWriter
import com.woodarddigital.soundbucket.core.model.ArtistRef
import com.woodarddigital.soundbucket.core.model.ClientErrorReport
import com.woodarddigital.soundbucket.core.model.EpisodeStreamResponse
import com.woodarddigital.soundbucket.core.model.ItemStreamResponse
import com.woodarddigital.soundbucket.core.model.OkResponse
import com.woodarddigital.soundbucket.core.model.RadioRequest
import com.woodarddigital.soundbucket.core.model.RadioResponse
import com.woodarddigital.soundbucket.core.model.TrackStreamsRequest
import com.woodarddigital.soundbucket.core.model.TrackStreamsResponse
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.network.PlaybackApi

fun track(id: String, durationMs: Long = 180_000, title: String = "Song $id") = TrackSummary(
    id = id,
    albumId = "album-1",
    albumTitle = "Album",
    libraryId = "lib",
    title = title,
    artists = listOf(ArtistRef("artist-1", "Artist")),
    albumArtist = ArtistRef("artist-1", "Artist"),
    durationMs = durationMs,
)

/** A PlaybackApi whose answers are set by each test, with a log of what was asked. */
class FakePlaybackApi : PlaybackApi {
    val trackRequests = mutableListOf<List<String>>()
    val radioRequests = mutableListOf<RadioRequest>()
    val itemStreamRequests = mutableListOf<String>()
    val episodeStreamRequests = mutableListOf<String>()
    val errors = mutableListOf<ClientErrorReport>()

    var expiresAt: () -> Long = { Long.MAX_VALUE / 2 }
    var urlFor: (String) -> String = { "https://bucket.example/t/$it?sig=1" }
    var unavailable: Set<String> = emptySet()
    /** The server cannot be reached: stream lookups fail as they do without a network. */
    @Volatile var unreachable = false
    var itemStreamAnswer: (String) -> ItemStreamResponse = { ItemStreamResponse(expiresAt(), emptyList()) }
    var episodeStreamAnswer: (String) -> EpisodeStreamResponse = {
        EpisodeStreamResponse(expiresAt(), "presigned", "https://bucket.example/e/$it", "audio/mpeg", 1000, "audio", "/api/episodes/$it/fetch")
    }
    var radioAnswer: (RadioRequest) -> RadioResponse = { RadioResponse(emptyList(), "s", "Seed") }

    override suspend fun itemStream(id: String): ItemStreamResponse {
        itemStreamRequests += id
        return itemStreamAnswer(id)
    }

    override suspend fun trackStreams(body: TrackStreamsRequest): TrackStreamsResponse {
        if (unreachable) throw java.net.UnknownHostException("server")
        trackRequests += body.trackIds
        return TrackStreamsResponse(
            expiresAt(),
            body.trackIds.filter { it !in unavailable }.map { com.woodarddigital.soundbucket.core.model.TrackStream(it, urlFor(it), "audio/mpeg", 1000) },
            body.trackIds.filter { it in unavailable },
        )
    }

    override suspend fun episodeStream(id: String): EpisodeStreamResponse {
        episodeStreamRequests += id
        return episodeStreamAnswer(id)
    }

    override suspend fun radio(body: RadioRequest): RadioResponse {
        radioRequests += body
        return radioAnswer(body)
    }

    override suspend fun clientError(body: ClientErrorReport): OkResponse {
        errors += body
        return OkResponse()
    }
}

class RecordedProgress(
    val itemId: String,
    val targetType: String,
    val positionMs: Long,
    val durationMs: Long,
    val isFinished: Boolean,
    val listenedMs: Long?,
    val streamed: Boolean?,
    val requestFlush: Boolean,
)

class RecordedPlay(
    val trackId: String,
    val contextType: String?,
    val contextId: String?,
    val startedAt: Long,
    val listenedMs: Long,
    val streamed: Boolean?,
)

class FakeOutbox : OutboxWriter {
    val progress = mutableListOf<RecordedProgress>()
    val plays = mutableListOf<RecordedPlay>()
    val bookmarks = mutableListOf<String>()

    override suspend fun enqueueProgress(
        itemId: String,
        targetType: String,
        positionMs: Long,
        durationMs: Long,
        isFinished: Boolean,
        listenedMs: Long?,
        streamed: Boolean?,
        requestFlush: Boolean,
    ) {
        progress += RecordedProgress(itemId, targetType, positionMs, durationMs, isFinished, listenedMs, streamed, requestFlush)
    }

    override suspend fun enqueueBookmarkUpsert(itemId: String, positionMs: Long, note: String, id: String, createdAt: Long?): String {
        bookmarks += "upsert:$id"
        return id
    }

    override suspend fun enqueueBookmarkDelete(id: String) {
        bookmarks += "delete:$id"
    }

    override suspend fun enqueuePlay(
        trackId: String,
        contextType: String?,
        contextId: String?,
        startedAt: Long,
        listenedMs: Long,
        streamed: Boolean?,
    ): String {
        plays += RecordedPlay(trackId, contextType, contextId, startedAt, listenedMs, streamed)
        return "play-${plays.size}"
    }
}
