package com.woodarddigital.soundbucket.core.player

import android.content.Context
import android.net.Uri
import androidx.media3.common.util.UnstableApi
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.FileDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.ResolvingDataSource
import androidx.media3.datasource.TransferListener
import androidx.media3.datasource.cache.Cache
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.CacheKeyFactory
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor
import androidx.media3.datasource.cache.SimpleCache
import androidx.media3.datasource.okhttp.OkHttpDataSource
import java.io.File
import java.io.IOException
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient

/** The stream cache is keyed on the `sb://` URI, so a presigned URL's changing query string never splits an entry. */
@UnstableApi
val SbCacheKeyFactory = CacheKeyFactory { spec: DataSpec -> spec.key ?: spec.uri.toString() }

/** An open failed because the stream could not be looked up (offline, server error). [cause] has the details. */
class ResolveFailedException(cause: Throwable) : IOException(cause.message ?: "could not resolve stream", cause)

/**
 * Builds the data source chain:
 *
 * ```
 * sb:// URI -> local file?  yes -> FileDataSource (no cache copy)
 *                           no  -> CacheDataSource(SimpleCache, key = sb:// URI)
 *                                    -> ResolvingDataSource(StreamResolver) -> OkHttpDataSource
 * ```
 *
 * The cache sits above the resolver, so a fully cached track replays without a lookup or a request. The resolver runs
 * on ExoPlayer's loader thread, where blocking is fine. [client] adds `Authorization: Bearer` for the server's own
 * origin only (its `AuthInterceptor` compares host and port), so a presigned bucket URL is requested without it.
 */
@UnstableApi
class PlaybackDataSourceFactory private constructor(
    private val client: OkHttpClient,
    private val resolver: StreamResolver,
    private val local: LocalMediaLookup,
    private val cacheProvider: () -> Cache?,
) : DataSource.Factory {

    constructor(client: OkHttpClient, resolver: StreamResolver, local: LocalMediaLookup, cache: Cache?) :
        this(client, resolver, local, { cache })

    companion object {
        /**
         * [cache] is first asked for when ExoPlayer creates a data source, on its playback thread, so opening the cache
         * (a settings read and an index database) never runs on the main thread while the service starts.
         */
        fun withLazyCache(client: OkHttpClient, resolver: StreamResolver, local: LocalMediaLookup, cache: () -> Cache?) =
            PlaybackDataSourceFactory(client, resolver, local, cache)
    }

    private val remote: DataSource.Factory by lazy {
        val cache = cacheProvider()
        val http = OkHttpDataSource.Factory(client)
        val resolving = ResolvingDataSource.Factory(http, SbResolver(resolver))
        if (cache == null) resolving
        else CacheDataSource.Factory()
            .setCache(cache)
            .setUpstreamDataSourceFactory(resolving)
            .setCacheKeyFactory(SbCacheKeyFactory)
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
    }

    override fun createDataSource(): DataSource =
        RoutingDataSource(local, FileDataSource.Factory().createDataSource(), remote.createDataSource(), onStale = { resolver.invalidate(it) })
}

/** Resolves `sb://` to a playable URI. Anything else (a file, an http URL) passes through. */
@UnstableApi
private class SbResolver(private val resolver: StreamResolver) : ResolvingDataSource.Resolver {
    override fun resolveDataSpec(dataSpec: DataSpec): DataSpec {
        val ref = MediaRef.parse(dataSpec.uri) ?: return dataSpec
        val stream = try {
            runBlocking { resolver.resolve(ref) }
        } catch (e: IOException) {
            // TrackUnavailableException and the like keep their type so the service can tell a skip from a retry.
            throw if (e is TrackUnavailableException || e is StreamNotFoundException || e is YoutubeNotReadyException) e else ResolveFailedException(e)
        }
        // The cache key stays the sb:// URI: CacheDataSource computed it above this layer.
        return dataSpec.buildUpon().setUri(Uri.parse(stream.url)).build()
    }

    override fun resolveReportedUri(uri: Uri): Uri = uri
}

/** Sends a downloaded file to [FileDataSource] and everything else to [remote]. */
@UnstableApi
private class RoutingDataSource(
    private val local: LocalMediaLookup,
    private val files: FileDataSource,
    private val remote: DataSource,
    private val onStale: (MediaRef) -> Unit,
) : DataSource {
    private var active: DataSource? = null

    override fun addTransferListener(transferListener: TransferListener) {
        files.addTransferListener(transferListener)
        remote.addTransferListener(transferListener)
    }

    override fun open(dataSpec: DataSpec): Long {
        val file = MediaRef.parse(dataSpec.uri)?.let(local::localFile)
        val source: DataSource
        val spec: DataSpec
        if (file != null && file.isFile) {
            source = files
            spec = dataSpec.buildUpon().setUri(Uri.fromFile(file)).build()
        } else {
            source = remote
            spec = dataSpec
        }
        active = source
        try {
            return source.open(spec)
        } catch (e: HttpDataSource.InvalidResponseCodeException) {
            // 403 (expired signature) or 410: forget the URL so ExoPlayer's own load retry asks the server for a fresh one
            // and carries on from the same position. A 401 is a sign-out, not an expiry, so it is left alone.
            if (source === remote && (e.responseCode == 403 || e.responseCode == 410)) MediaRef.parse(dataSpec.uri)?.let(onStale)
            throw e
        }
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int = active!!.read(buffer, offset, length)

    override fun getUri(): Uri? = active?.uri

    override fun getResponseHeaders(): Map<String, List<String>> = active?.responseHeaders ?: emptyMap()

    override fun close() {
        try {
            active?.close()
        } finally {
            active = null
        }
    }
}

/** One [SimpleCache] per process. [maxBytes] is read when the cache opens, so a changed limit applies at the next start. */
@UnstableApi
fun openStreamCache(context: Context, maxBytes: Long, dir: File = File(context.cacheDir, "streams")): SimpleCache =
    SimpleCache(dir, LeastRecentlyUsedCacheEvictor(maxBytes), StandaloneDatabaseProvider(context))
