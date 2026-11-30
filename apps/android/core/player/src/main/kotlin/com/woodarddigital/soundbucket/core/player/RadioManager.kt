package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.model.RadioRequest
import com.woodarddigital.soundbucket.core.model.RadioSeed
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.network.PlaybackApi
import kotlin.coroutines.cancellation.CancellationException

/** A radio queue: its seed, the server's session token and what has already been queued. */
class RadioSession(val seed: RadioSeed, var session: String?, val seedTitle: String) {
    /** Ids already played or queued, newest last, for the server's `exclude` (capped at 1000). */
    val seen = LinkedHashSet<String>()

    var fetching = false
    var active = true

    fun exclude(): List<String> = seen.toList().takeLast(RadioManager.MAX_EXCLUDE)
}

/** One batch of radio tracks for the service to queue. */
data class RadioBatch(val tracks: List<TrackSummary>, val seedTitle: String, val session: RadioSession)

/**
 * Radio and autoplay over `POST /api/music/radio` (inventory 2.7). The service decides when to ask; this class owns the
 * requests and the session state.
 *
 * - [start] fetches the first batch (25 tracks). The radio queue is named "<seedTitle> radio".
 * - [refill] runs when 3 or fewer tracks remain: same seed and session token, `exclude` = played and queued ids
 *   (newest 1000); unseen tracks are queued. An empty batch ends the radio.
 * - [autoplay] runs when an album, playlist or liked queue is about to end with repeat off: seed = the last 5 distinct
 *   started tracks, `exclude` = the queue. It is skipped for radio, virtual lists, and when the account's
 *   `musicAutoplay` preference is off (it is on when the account never set it).
 *
 * Failures are swallowed (returning null): radio is a bonus and must never interrupt playback. The server allows 30
 * requests a minute, and the service asks at most once per track start.
 */
class RadioManager(private val api: PlaybackApi) {

    suspend fun start(seed: RadioSeed): RadioBatch? {
        val res = try {
            api.radio(RadioRequest(seed, limit = BATCH))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return null
        }
        if (res.tracks.isEmpty()) return null
        val s = RadioSession(seed, res.session.ifEmpty { null }, res.seedTitle)
        res.tracks.forEach { s.seen += it.id }
        return RadioBatch(res.tracks, res.seedTitle, s)
    }

    /** Next batch for an active radio, or null (nothing new, failure, or already fetching). */
    suspend fun refill(session: RadioSession): List<TrackSummary>? {
        if (!session.active || session.fetching) return null
        session.fetching = true
        try {
            val res = api.radio(RadioRequest(session.seed, session.exclude(), BATCH, session.session))
            if (res.session.isNotEmpty()) session.session = res.session
            val fresh = res.tracks.filter { session.seen.add(it.id) }
            if (fresh.isEmpty()) {
                session.active = false
                return null
            }
            return fresh
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return null
        } finally {
            session.fetching = false
        }
    }

    /** Similar music after the last track of [context]. [startedIds] are the tracks heard, [queueIds] the whole queue. */
    suspend fun autoplay(startedIds: List<String>, queueIds: List<String>): RadioBatch? {
        val seeds = startedIds.reversed().distinct().take(AUTOPLAY_SEEDS).reversed()
        if (seeds.isEmpty()) return null
        val res = try {
            api.radio(RadioRequest(RadioSeed("tracks", ids = seeds), exclude = queueIds.takeLast(MAX_EXCLUDE), limit = BATCH))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return null
        }
        if (res.tracks.isEmpty()) return null
        val s = RadioSession(RadioSeed("tracks", ids = seeds), res.session.ifEmpty { null }, res.seedTitle)
        queueIds.forEach { s.seen += it }
        res.tracks.forEach { s.seen += it.id }
        return RadioBatch(res.tracks, res.seedTitle, s)
    }

    companion object {
        const val BATCH = 25
        const val LOW_WATER = 3
        const val MAX_EXCLUDE = 1000
        const val AUTOPLAY_SEEDS = 5

        /** The web's rule: autoplay is on unless the account turned it off. */
        fun autoplayAllowed(preference: Boolean?): Boolean = preference != false

        /** Queue types that may continue into autoplay when they end. */
        fun canAutoplayFrom(context: QueueContext?): Boolean =
            context != null && !context.virtual && context.type in AUTOPLAY_CONTEXTS

        private val AUTOPLAY_CONTEXTS = setOf("album", "playlist", "liked")
    }
}
