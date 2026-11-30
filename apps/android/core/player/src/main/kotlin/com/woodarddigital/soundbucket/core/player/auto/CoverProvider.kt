package com.woodarddigital.soundbucket.core.player.auto

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.graphics.Bitmap
import android.net.Uri
import android.os.ParcelFileDescriptor
import coil3.ImageLoader
import coil3.request.ImageRequest
import coil3.request.SuccessResult
import coil3.request.allowHardware
import coil3.toBitmap
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.core.network.TokenStore
import com.woodarddigital.soundbucket.core.network.coverUrl
import dagger.hilt.EntryPoint
import dagger.hilt.InstallIn
import dagger.hilt.android.EntryPointAccessors
import dagger.hilt.components.SingletonComponent
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileNotFoundException
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull

@EntryPoint
@InstallIn(SingletonComponent::class)
interface CoverEntryPoint {
    fun imageLoader(): ImageLoader

    fun tokenStore(): TokenStore
}

/**
 * Serves cover images to Android Auto and other media browsers by content URI, because a head unit cannot send the bearer
 * token that `/api/items/:id/cover` needs. It is exported (Auto reads it from another process) but only ever reads:
 *
 * - one URI shape ([CoverUris.parse]); any other path, id or query is refused,
 * - mode `r` only, no `query`, `insert`, `update` or `delete`,
 * - the bytes are a cover fetched through the app's Coil loader (its disk cache first), re-encoded as a JPEG,
 * - it never opens a file the caller names,
 * - while signed out (no token held) it serves nothing, not even a cover that is still cached.
 */
class CoverProvider : ContentProvider() {
    private val uris: CoverUris by lazy { CoverUris(CoverUris.authorityOf(context!!.packageName)) }

    private val files: CoverFiles by lazy {
        val ctx = context!!.applicationContext
        val loader = EntryPointAccessors.fromApplication(ctx, CoverEntryPoint::class.java).imageLoader()
        CoverFiles(File(ctx.cacheDir, "auto-covers"), load = { r -> fetch(ctx, loader, r) })
    }

    private val tokens: TokenStore by lazy {
        EntryPointAccessors.fromApplication(context!!.applicationContext, CoverEntryPoint::class.java).tokenStore()
    }

    private fun signedOut(): Boolean = runCatching { tokens.tokenBlocking() }.getOrNull() == null

    override fun onCreate(): Boolean = true

    override fun getType(uri: Uri): String? = if (!signedOut() && uris.parse(uri) != null) "image/jpeg" else null

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw FileNotFoundException("read only")
        if (signedOut()) throw FileNotFoundException("signed out")
        val request = uris.parse(uri) ?: throw FileNotFoundException("not a cover")
        val file = runBlocking { withTimeoutOrNull(FETCH_TIMEOUT_MS) { files.fileFor(request) } } ?: throw FileNotFoundException("timed out")
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0

    private suspend fun fetch(ctx: android.content.Context, loader: ImageLoader, r: CoverRequest): ByteArray? {
        val px = if (r.size == CoverSize.Thumb) THUMB_PX else FULL_PX
        val request = ImageRequest.Builder(ctx).data(coverUrl(r.id, r.hash, r.size)).size(px).allowHardware(false).build()
        val result = loader.execute(request) as? SuccessResult ?: return null
        val out = ByteArrayOutputStream()
        result.image.toBitmap().compress(Bitmap.CompressFormat.JPEG, 88, out)
        return out.toByteArray()
    }

    private companion object {
        const val FETCH_TIMEOUT_MS = 10_000L
        const val THUMB_PX = 256
        const val FULL_PX = 1024
    }
}
