package com.woodarddigital.soundbucket.di

import android.content.Context
import coil3.ImageLoader
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import coil3.disk.DiskCache
import dagger.Binds
import dagger.Module
import dagger.multibindings.IntoSet
import com.woodarddigital.soundbucket.core.data.LocalWiper
import java.io.File
import javax.inject.Inject
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton
import okhttp3.OkHttpClient
import okio.Path.Companion.toOkioPath

/** Size of the cover cache under `cacheDir/covers`. */
const val COVER_CACHE_BYTES: Long = 100L * 1024 * 1024

/**
 * The one Coil loader. It fetches through the app's [OkHttpClient]: `BaseUrlInterceptor` swaps the placeholder host in
 * `coverUrl(...)` for the configured server and the origin-scoped auth interceptor adds the bearer token. The server
 * sends `Cache-Control: private, max-age=31536000` with an ETag on covers; Coil's network fetcher honours it, so we do
 * not override anything. Memory cache is Coil's default (a share of the app's heap).
 */
@Module
@InstallIn(SingletonComponent::class)
object ImageModule {
    @Provides
    @Singleton
    fun imageLoader(@ApplicationContext context: Context, client: OkHttpClient): ImageLoader =
        ImageLoader.Builder(context)
            .components { add(OkHttpNetworkFetcherFactory(callFactory = { client })) }
            .diskCache {
                DiskCache.Builder()
                    .directory(context.cacheDir.resolve("covers").toOkioPath())
                    .maxSizeBytes(COVER_CACHE_BYTES)
                    .build()
            }
            .build()
}

@Module
@InstallIn(SingletonComponent::class)
abstract class ImageBindsModule {
    @Binds @IntoSet abstract fun cachesWiper(impl: CachesWiper): LocalWiper
}

/**
 * Sign-out for image and HTTP caches, which hold one account's covers and API responses: Coil's memory and disk caches
 * (`cacheDir/covers`), OkHttp's cache (`cacheDir/http`) and the re-encoded covers served to Android Auto
 * (`cacheDir/auto-covers`). Open caches are emptied through their own APIs, so their journals stay valid.
 */
class CachesWiper @Inject constructor(
    private val imageLoader: ImageLoader,
    private val client: OkHttpClient,
    @ApplicationContext private val context: Context,
) : LocalWiper {
    override suspend fun wipe() = wipeCaches(imageLoader, client, context.cacheDir)
}

internal fun wipeCaches(imageLoader: ImageLoader, client: OkHttpClient, cacheDir: File) {
    runCatching { imageLoader.memoryCache?.clear() }
    runCatching { imageLoader.diskCache?.clear() }
    runCatching { client.cache?.evictAll() }
    // The two open caches own their directories (journals included); only the plain Auto cover files are deleted by hand.
    runCatching { File(cacheDir, "auto-covers").listFiles()?.forEach { f -> f.deleteRecursively() } }
}
