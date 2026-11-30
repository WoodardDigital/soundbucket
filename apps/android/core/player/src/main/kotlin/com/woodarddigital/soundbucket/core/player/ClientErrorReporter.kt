package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.model.ClientErrorReport
import com.woodarddigital.soundbucket.core.network.PlaybackApi
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * Reports a playback failure to `POST /api/client-errors` (kind `playback`, log only). At most [cap] reports per run
 * (the web's 25 per page load). A failed report is dropped: reporting must never make things worse.
 */
class ClientErrorReporter(
    private val api: PlaybackApi,
    private val scope: CoroutineScope,
    private val appVersion: String,
    private val cap: Int = 25,
) {
    private val sent = AtomicInteger()

    /** [target] is `book`, `episode` or `track`; [source] is `stream` or `download`. */
    fun playback(target: String, source: String, code: String, message: String) {
        if (sent.incrementAndGet() > cap) return
        scope.launch {
            runCatching {
                api.clientError(
                    ClientErrorReport(
                        kind = "playback",
                        message = "Playback failed: $message".take(500),
                        page = "/player",
                        appVersion = appVersion.take(64),
                        context = mapOf("target" to target, "source" to source, "code" to code),
                    ),
                )
            }
        }
    }
}
