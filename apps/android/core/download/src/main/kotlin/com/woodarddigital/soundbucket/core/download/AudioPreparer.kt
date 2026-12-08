package com.woodarddigital.soundbucket.core.download

import com.woodarddigital.soundbucket.core.network.PLACEHOLDER_HOST
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/** The answer to "make an audio-only copy of this video episode" (`POST /api/episodes/:id/audio`). */
sealed interface PrepareResult {
    /** 200: the audio copy is built; fetch it with `fetch?dl=1&audio=1`. */
    data class Ready(val size: Long?) : PrepareResult

    /** 202: the server is still extracting. Not an error and not a loop: the worker backs off and asks again later. */
    data class Preparing(val bytesDone: Long?) : PrepareResult

    /** 422 `audio_extract_failed`: [reason] is `unsupported_audio_codec`, `extract_failed` or `not_video`. */
    data class Failed(val reason: String) : PrepareResult

    data object Forbidden : PrepareResult
    data object Gone : PrepareResult

    /** The server or the network could not answer right now. */
    data class Retry(val afterSec: Int? = null) : PrepareResult
}

class AudioPreparer(private val client: OkHttpClient) {
    suspend fun prepare(episodeId: String): PrepareResult = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url("https://$PLACEHOLDER_HOST/api/episodes/$episodeId/audio")
            .post(ByteArray(0).toRequestBody())
            .build()
        try {
            client.newCall(request).execute().use { res ->
                val text = runCatching { res.body.string() }.getOrDefault("")
                when (res.code) {
                    200 -> PrepareResult.Ready(number(text, "size"))
                    202 -> PrepareResult.Preparing(number(text, "bytesDone"))
                    422 -> PrepareResult.Failed(Regex("\"reason\"\\s*:\\s*\"([^\"]+)\"").find(text)?.groupValues?.get(1) ?: "extract_failed")
                    403 -> PrepareResult.Forbidden
                    404 -> PrepareResult.Gone
                    409 -> PrepareResult.Failed(
                        if (text.contains("youtube_not_ready")) Regex("\"state\"\\s*:\\s*\"([^\"]+)\"").find(text)?.groupValues?.get(1)?.let { "youtube_$it" } ?: "youtube_not_ready" else "http_409",
                    )
                    429 -> PrepareResult.Retry(res.header("Retry-After")?.trim()?.toIntOrNull())
                    503 -> PrepareResult.Failed("podcasts_disabled")
                    in 500..599 -> PrepareResult.Retry()
                    else -> PrepareResult.Failed("http_${res.code}")
                }
            }
        } catch (e: IOException) {
            PrepareResult.Retry()
        }
    }

    private fun number(json: String, field: String): Long? =
        Regex("\"$field\"\\s*:\\s*(\\d+)").find(json)?.groupValues?.get(1)?.toLongOrNull()
}

/** `unsupported_audio_codec`: streaming works, a download cannot (no Retry button). */
const val UNSUPPORTED_AUDIO_CODEC = "unsupported_audio_codec"
