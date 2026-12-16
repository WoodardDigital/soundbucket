package com.woodarddigital.soundbucket.core.network

import java.io.File
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.Json
import okhttp3.Cache
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory

/** Lenient on read (newer servers add fields), explicit on write (defaults such as `client` are sent). */
val SoundBucketJson: Json = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
    explicitNulls = false
}

/** The one OkHttp client. OkHttp pools HTTP/2 connections; the small disk cache is for covers (API calls are no-store). */
fun buildOkHttpClient(
    tokens: TokenStore,
    settings: ClientSettings,
    events: SessionEvents,
    json: Json = SoundBucketJson,
    cacheDir: File? = null,
    clock: ServerClock? = null,
): OkHttpClient = OkHttpClient.Builder()
    .addInterceptor(ErrorMappingInterceptor(json))
    .addInterceptor(BaseUrlInterceptor(settings))
    .addInterceptor(AuthInterceptor(tokens, settings, events, json))
    .apply { if (clock != null) addInterceptor(ClockInterceptor(clock)) }
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(30, TimeUnit.SECONDS)
    .apply { if (cacheDir != null) cache(Cache(cacheDir, 32L * 1024 * 1024)) }
    .build()

private fun retrofit(client: OkHttpClient, json: Json): Retrofit =
    Retrofit.Builder()
        .baseUrl("https://$PLACEHOLDER_HOST/")
        .client(client)
        .addConverterFactory(json.asConverterFactory("application/json".toMediaType()))
        .build()

fun buildApi(client: OkHttpClient, json: Json = SoundBucketJson): SoundBucketApi =
    retrofit(client, json).create(SoundBucketApi::class.java)

fun buildItemsApi(client: OkHttpClient, json: Json = SoundBucketJson): ItemsApi =
    retrofit(client, json).create(ItemsApi::class.java)

fun buildSermonsApi(client: OkHttpClient, json: Json = SoundBucketJson): SermonsApi =
    retrofit(client, json).create(SermonsApi::class.java)

fun buildProgressApi(client: OkHttpClient, json: Json = SoundBucketJson): ProgressApi =
    retrofit(client, json).create(ProgressApi::class.java)

fun buildMusicApi(client: OkHttpClient, json: Json = SoundBucketJson): MusicApi =
    retrofit(client, json).create(MusicApi::class.java)

fun buildPodcastsApi(client: OkHttpClient, json: Json = SoundBucketJson): PodcastsApi =
    retrofit(client, json).create(PodcastsApi::class.java)

fun buildRequestsApi(client: OkHttpClient, json: Json = SoundBucketJson): RequestsApi =
    retrofit(client, json).create(RequestsApi::class.java)

fun buildPlaybackApi(client: OkHttpClient, json: Json = SoundBucketJson): PlaybackApi =
    retrofit(client, json).create(PlaybackApi::class.java)

/**
 * The client behind the player's data source: the app's client minus [ErrorMappingInterceptor] (so a 403 on an expired
 * presigned URL reaches Media3 as an HTTP status, not as an [ApiException]), minus [ClockInterceptor] (a bucket's
 * `Date` header must not move the sync clock) and minus the cover cache. It keeps the origin-scoped [AuthInterceptor]:
 * the bearer goes to the server's own origin only, never to a bucket host.
 */
fun OkHttpClient.forPlayback(): OkHttpClient = newBuilder()
    .apply { interceptors().removeAll { it is ErrorMappingInterceptor || it is ClockInterceptor } }
    .cache(null)
    .build()

fun buildSkipApi(client: OkHttpClient, json: Json = SoundBucketJson): SkipApi =
    retrofit(client, json).create(SkipApi::class.java)

fun buildYoutubeApi(client: OkHttpClient, json: Json = SoundBucketJson): YoutubeApi =
    retrofit(client, json).create(YoutubeApi::class.java)
