package com.woodarddigital.soundbucket.core.network

import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import okhttp3.Interceptor
import okhttp3.Response

/**
 * The server's idea of "now". Progress and bookmark writes are last-write-wins on `clientUpdatedAt`, so a phone with a
 * wrong clock would overwrite newer positions. [ClockInterceptor] measures the skew from response `Date` headers;
 * stamp writes with [now] rather than `System.currentTimeMillis()`.
 *
 * Skew of [TOLERANCE_MS] or less is ignored (offset 0): HTTP `Date` has one-second resolution and transit time adds
 * noise, so correcting small differences would only add error.
 */
class ServerClock(private val timeSource: () -> Long = System::currentTimeMillis) {
    private val offsetMs = AtomicLong(0)

    /** Server time minus device time; 0 when the device clock is close enough. */
    val offset: Long get() = offsetMs.get()

    /** Epoch ms on the server's clock. */
    fun now(): Long = timeSource() + offsetMs.get()

    /** Records the skew seen in a response that the server stamped at [serverTimeMs]. */
    fun observe(serverTimeMs: Long) {
        val diff = serverTimeMs - timeSource()
        offsetMs.set(if (abs(diff) > TOLERANCE_MS) diff else 0)
    }

    /** Parses an HTTP-date `Date` header and calls [observe]. A missing or malformed header changes nothing. */
    fun observeDateHeader(header: String?) {
        val serverMs = parseHttpDate(header) ?: return
        observe(serverMs)
    }

    companion object {
        const val TOLERANCE_MS = 2 * 60 * 1000L

        internal fun parseHttpDate(header: String?): Long? {
            if (header.isNullOrBlank()) return null
            return runCatching {
                ZonedDateTime.parse(header.trim(), DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli()
            }.getOrNull()
        }
    }
}

/**
 * Feeds [ServerClock] from the `Date` header of successful responses that came over the network. Cached responses
 * are ignored: their `Date` is when they were stored, not the present time.
 */
class ClockInterceptor(
    private val clock: ServerClock,
    /** Only our own server's time counts; the passkey `assetlinks.json` host (or any other) must not move the clock. */
    private val ours: (okhttp3.HttpUrl) -> Boolean = { true },
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val req = chain.request()
        val res = chain.proceed(req)
        if (ours(req.url) && res.isSuccessful && res.networkResponse != null && res.cacheResponse == null) {
            clock.observeDateHeader(res.header("Date"))
        }
        return res
    }
}
