package com.woodarddigital.soundbucket.core.player

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import androidx.media3.common.util.BitmapLoader
import androidx.media3.common.util.UnstableApi
import coil3.ImageLoader
import coil3.request.ErrorResult
import coil3.request.ImageRequest
import coil3.request.SuccessResult
import coil3.size.Precision
import coil3.request.allowHardware
import coil3.toBitmap
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.MoreExecutors
import com.google.common.util.concurrent.SettableFuture
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * The session's artwork loader (notification and lock screen). Media3's default loader has its own HTTP stack, so it
 * could not resolve the placeholder host in `coverUrl(...)` and would never send the bearer token. This one asks the
 * app's Coil [ImageLoader], whose OkHttp client rewrites the placeholder host to the configured server (BaseUrlInterceptor),
 * adds the bearer for our origin only (AuthInterceptor), and keeps the answers in the immutable cover disk cache. A cover
 * already shown in the app therefore loads here with no request, and offline a cached cover still appears. A failure
 * is reported to Media3, which then shows no artwork. URIs carry no token.
 */
@UnstableApi
class CoilBitmapLoader(
    private val context: Context,
    private val imageLoader: ImageLoader,
    private val scope: CoroutineScope,
    private val maxSizePx: Int = MAX_SIZE_PX,
) : BitmapLoader {
    override fun supportsMimeType(mimeType: String): Boolean = androidx.media3.common.util.Util.isBitmapFactorySupportedMimeType(mimeType)

    override fun decodeBitmap(data: ByteArray): ListenableFuture<Bitmap> {
        val future = SettableFuture.create<Bitmap>()
        val bitmap = BitmapFactory.decodeByteArray(data, 0, data.size)
        if (bitmap != null) future.set(bitmap) else future.setException(IllegalArgumentException("not an image"))
        return future
    }

    override fun loadBitmap(uri: Uri): ListenableFuture<Bitmap> {
        val future = SettableFuture.create<Bitmap>()
        val job = scope.launch {
            try {
                val request = ImageRequest.Builder(context).data(uri.toString()).size(maxSizePx).precision(Precision.INEXACT).allowHardware(false).build()
                when (val result = imageLoader.execute(request)) {
                    is SuccessResult -> future.set(result.image.toBitmap())
                    is ErrorResult -> future.setException(result.throwable)
                }
            } catch (e: CancellationException) {
                future.cancel(false)
                throw e
            } catch (e: Exception) {
                future.setException(e)
            }
        }
        future.addListener({ if (future.isCancelled) job.cancel() }, MoreExecutors.directExecutor())
        return future
    }

    companion object {
        /** Notification art does not need more than this on any phone. */
        const val MAX_SIZE_PX = 512
    }
}
