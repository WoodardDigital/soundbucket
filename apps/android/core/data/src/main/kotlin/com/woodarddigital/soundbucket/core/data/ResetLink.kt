package com.woodarddigital.soundbucket.core.data

import java.net.URI
import java.net.URLDecoder

/** A password reset token, and the server it belongs to when the link says (https links and `?server=` do). */
data class ResetLink(val token: String, val server: String?)

private val TOKEN = Regex("^[A-Za-z0-9_-]{8,256}$")

/**
 * Reads a reset link the app was opened with (or one that was pasted):
 * - `https://host[/prefix]/reset/<token>`, the link the admin screen and `soundbucket user reset-password` give
 * - `soundbucket://reset/<token>[?server=<origin>]`
 * Returns null for anything else, including a malformed token.
 */
fun parseResetLink(text: String?): ResetLink? {
    val s = text?.trim().orEmpty()
    if (s.isEmpty() || !s.contains("://")) return null
    val uri = runCatching { URI(s) }.getOrNull() ?: return null
    val segments = (uri.rawPath ?: "").split('/').filter { it.isNotEmpty() }.map { runCatching { URLDecoder.decode(it, "UTF-8") }.getOrDefault(it) }
    return when (uri.scheme?.lowercase()) {
        "https", "http" -> {
            val i = segments.indexOf("reset")
            val token = segments.getOrNull(i + 1) ?: return null
            if (i < 0 || uri.host == null || !TOKEN.matches(token)) return null
            val port = if (uri.port > 0) ":${uri.port}" else ""
            val prefix = segments.take(i).joinToString("") { "/$it" }
            ResetLink(token, "${uri.scheme}://${uri.host}$port$prefix")
        }
        "soundbucket" -> {
            if (uri.host != "reset") return null
            val token = segments.firstOrNull()?.takeIf { TOKEN.matches(it) } ?: return null
            val server = uri.rawQuery?.split('&')?.map { it.split('=', limit = 2) }
                ?.firstOrNull { it[0] == "server" }?.getOrNull(1)
                ?.let { runCatching { URLDecoder.decode(it, "UTF-8") }.getOrDefault(it) }?.takeIf { it.startsWith("http") }
            ResetLink(token, server)
        }
        else -> null
    }
}
