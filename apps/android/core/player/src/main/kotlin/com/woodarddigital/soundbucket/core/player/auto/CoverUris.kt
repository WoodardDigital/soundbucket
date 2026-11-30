package com.woodarddigital.soundbucket.core.player.auto

import android.net.Uri
import com.woodarddigital.soundbucket.core.network.CoverSize

/** A cover the provider is allowed to serve. */
data class CoverRequest(val id: String, val hash: String?, val size: CoverSize)

/**
 * The content URIs of cover art for Android Auto and other media browsers: `content://<package>.covers/cover/<id>?s=thumb|full&v=<hash>`.
 * A head unit cannot send our bearer token, so it asks the app's [CoverProvider] instead. [parse] is the whitelist: it
 * accepts exactly this shape with plain ids and hashes and nothing else, so the provider cannot be pointed at a file,
 * another path or a made-up host.
 */
class CoverUris(val authority: String) {
    fun thumb(id: String, hash: String?): Uri = build(id, hash, CoverSize.Thumb)
    fun full(id: String, hash: String?): Uri = build(id, hash, CoverSize.Full)

    fun build(id: String, hash: String?, size: CoverSize): Uri =
        Uri.Builder().scheme("content").authority(authority).appendPath(PATH).appendPath(id)
            .appendQueryParameter("s", size.wire).apply { if (!hash.isNullOrEmpty()) appendQueryParameter("v", hash) }.build()

    fun parse(uri: Uri): CoverRequest? {
        if (uri.scheme != "content" || uri.authority != authority) return null
        val segments = uri.pathSegments
        if (segments.size != 2 || segments[0] != PATH) return null
        val id = segments[1]
        if (!SAFE.matches(id)) return null
        val size = CoverSize.entries.firstOrNull { it.wire == uri.getQueryParameter("s") } ?: return null
        val hash = uri.getQueryParameter("v")
        if (hash != null && !SAFE.matches(hash)) return null
        if (uri.queryParameterNames.any { it != "s" && it != "v" }) return null
        return CoverRequest(id, hash, size)
    }

    companion object {
        const val PATH = "cover"
        const val SUFFIX = ".covers"
        private val SAFE = Regex("(?!\\.+$)[A-Za-z0-9_.-]{1,128}")

        fun authorityOf(packageName: String) = packageName + SUFFIX
    }
}
