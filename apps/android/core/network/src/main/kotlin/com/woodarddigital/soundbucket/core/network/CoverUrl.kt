package com.woodarddigital.soundbucket.core.network

import java.net.URLEncoder

/** `thumb` for lists and tiles, `full` for the player and detail headers. */
enum class CoverSize(val wire: String) { Thumb("thumb"), Full("full") }

/**
 * Cover art URL for a book, album or episode id (`GET /api/items/<id>/cover`). The host is the placeholder that
 * [BaseUrlInterceptor] rewrites to the configured server, so a Coil client built on the app's OkHttpClient resolves
 * it and sends the bearer token. [hash] is the item's `coverHash`; it busts the cache when the art changes. Playlist
 * covers use their `coverAlbumId` as [id].
 */
fun coverUrl(id: String, hash: String?, size: CoverSize): String = buildString {
    append("https://").append(PLACEHOLDER_HOST).append("/api/items/")
    append(URLEncoder.encode(id, "UTF-8").replace("+", "%20"))
    append("/cover?size=").append(size.wire)
    if (!hash.isNullOrEmpty()) append("&v=").append(URLEncoder.encode(hash, "UTF-8"))
}
