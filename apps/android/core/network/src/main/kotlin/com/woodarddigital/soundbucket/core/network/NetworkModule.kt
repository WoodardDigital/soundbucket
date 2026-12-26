package com.woodarddigital.soundbucket.core.network

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.preferencesDataStore
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import java.io.File
import javax.inject.Singleton
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient

private val Context.sessionDataStore: DataStore<Preferences> by preferencesDataStore("session")
private val Context.settingsDataStore: DataStore<Preferences> by preferencesDataStore("settings")

@Module
@InstallIn(SingletonComponent::class)
object NetworkModule {
    @Provides
    @Singleton
    fun json(): Json = SoundBucketJson

    @Provides
    @Singleton
    fun sessionEvents(): SessionEvents = SessionEvents()

    @Provides
    @Singleton
    fun clientSettings(@ApplicationContext context: Context): ClientSettings =
        ClientSettings(context.settingsDataStore)

    @Provides
    @Singleton
    fun tokenStore(@ApplicationContext context: Context): TokenStore =
        DataStoreTokenStore(context.sessionDataStore, KeystoreSecretCipher())

    @Provides
    @Singleton
    fun okHttp(
        @ApplicationContext context: Context,
        tokens: TokenStore,
        settings: ClientSettings,
        events: SessionEvents,
        json: Json,
        clock: ServerClock,
    ): OkHttpClient {
        // Older versions kept a 32 MB HTTP cache of covers here, under Coil's own cover cache: delete what is left of it.
        Thread { runCatching { File(context.cacheDir, LEGACY_HTTP_CACHE_DIR).deleteRecursively() } }.apply { isDaemon = true }.start()
        return buildOkHttpClient(tokens, settings, events, json, clock)
    }

    private const val LEGACY_HTTP_CACHE_DIR = "http"

    @Provides
    @Singleton
    fun serverClock(): ServerClock = ServerClock()

    @Provides
    @Singleton
    fun api(client: OkHttpClient, json: Json): SoundBucketApi = buildApi(client, json)

    @Provides
    @Singleton
    fun itemsApi(client: OkHttpClient, json: Json): ItemsApi = buildItemsApi(client, json)

    @Provides
    @Singleton
    fun sermonsApi(client: OkHttpClient, json: Json): SermonsApi = buildSermonsApi(client, json)

    @Provides
    @Singleton
    fun progressApi(client: OkHttpClient, json: Json): ProgressApi = buildProgressApi(client, json)

    @Provides
    @Singleton
    fun musicApi(client: OkHttpClient, json: Json): MusicApi = buildMusicApi(client, json)

    @Provides
    @Singleton
    fun podcastsApi(client: OkHttpClient, json: Json): PodcastsApi = buildPodcastsApi(client, json)

    @Provides
    @Singleton
    fun requestsApi(client: OkHttpClient, json: Json): RequestsApi = buildRequestsApi(client, json)

    @Provides
    @Singleton
    fun playbackApi(client: OkHttpClient, json: Json): PlaybackApi = buildPlaybackApi(client, json)

    @Provides
    @Singleton
    fun skipApi(client: OkHttpClient, json: Json): SkipApi = buildSkipApi(client, json)

    @Provides
    @Singleton
    fun youtubeApi(client: OkHttpClient, json: Json): YoutubeApi = buildYoutubeApi(client, json)
}
