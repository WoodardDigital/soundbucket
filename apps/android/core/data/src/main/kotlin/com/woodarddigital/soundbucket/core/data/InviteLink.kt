package com.woodarddigital.soundbucket.core.data

import java.net.URI
import java.net.URLDecoder

/** An invite code, and the server it belongs to when the link says (https links and `?server=` do). */
data class InviteLink(val code: String, val server: String?)

private val BARE_CODE = Regex("^[A-Za-z0-9_-]{6,128}$")

/**
 * Reads what a person pastes, or what a link opens the app with:
 * - `https://host[/prefix]/invite/<code>`, the link the admin screen shows
 * - `soundbucket://invite/<code>[?server=<origin>]`
 * - a bare code
 * Returns null for anything else.
 */
fun parseInviteLink(text: String?): InviteLink? {
    val s = text?.trim().orEmpty()
    if (s.isEmpty()) return null
    if (!s.contains("://")) return s.takeIf { BARE_CODE.matches(it) }?.let { InviteLink(it, null) }
    val uri = runCatching { URI(s) }.getOrNull() ?: return null
    val segments = (uri.rawPath ?: "").split('/').filter { it.isNotEmpty() }.map { decode(it) }
    return when (uri.scheme?.lowercase()) {
        "https", "http" -> {
            val i = segments.indexOf("invite")
            val code = segments.getOrNull(i + 1) ?: return null
            if (i < 0 || uri.host == null) return null
            val port = if (uri.port > 0) ":${uri.port}" else ""
            val prefix = segments.take(i).joinToString("") { "/$it" }
            InviteLink(code, "${uri.scheme}://${uri.host}$port$prefix")
        }
        "soundbucket" -> {
            if (uri.host != "invite") return null
            val code = segments.firstOrNull() ?: return null
            InviteLink(code, queryParam(uri.rawQuery, "server")?.takeIf { it.startsWith("http") })
        }
        else -> null
    }
}

private fun decode(s: String) = runCatching { URLDecoder.decode(s, "UTF-8") }.getOrDefault(s)

private fun queryParam(rawQuery: String?, name: String): String? =
    rawQuery?.split('&')?.map { it.split('=', limit = 2) }
        ?.firstOrNull { it[0] == name }?.getOrNull(1)?.let(::decode)
