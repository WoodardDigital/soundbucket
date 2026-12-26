package com.woodarddigital.soundbucket.core.player

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.preferencesDataStore
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.cache.SimpleCache
import com.woodarddigital.soundbucket.core.download.DownloadedFiles
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.PlaybackApi
import com.woodarddigital.soundbucket.core.network.forPlayback
import dagger.Binds
import dagger.Module
import dagger.multibindings.IntoSet
import com.woodarddigital.soundbucket.core.data.LocalWiper
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient

private val Context.playerDataStore: DataStore<Preferences> by preferencesDataStore("player")

@Module
@InstallIn(SingletonComponent::class)
@UnstableApi
abstract class PlayerBindsModule {
    @Binds abstract fun spokenSource(impl: RepositorySpokenSource): SpokenSource
    @Binds abstract fun segmentSource(impl: RepositorySegmentSource): SegmentSource
    @Binds abstract fun playerClient(impl: MediaControllerPlayerClient): PlayerClient
    @Binds abstract fun snippetPreview(impl: ExoSnippetPreview): SnippetPreview
    @Binds @IntoSet abstract fun streamCacheWiper(impl: StreamCacheWiper): LocalWiper
}

@Module
@InstallIn(SingletonComponent::class)
object PlayerProvidesModule {
    @Provides
    @Singleton
    fun playerSettings(@ApplicationContext context: Context): PlayerSettings = PlayerSettings(context.playerDataStore)

    /** Downloaded files (A3): a track, a book file or an episode that is on this phone plays from there. */
    @Provides
    @Singleton
    fun localMedia(files: DownloadedFiles): LocalMediaLookup = DownloadsLocalMedia(files)

    @Provides
    @Singleton
    fun bookFiles(): BookFilesCache = BookFilesCache()

    @Provides
    @Singleton
    fun playbackNetwork(@ApplicationContext context: Context): PlaybackNetwork = AndroidPlaybackNetwork(context)

    @Provides
    @Singleton
    fun radioManager(api: PlaybackApi): RadioManager = RadioManager(api)

    @Provides
    @Singleton
    fun streamResolver(api: PlaybackApi, settings: ClientSettings, local: LocalMediaLookup): StreamResolver =
        StreamResolver(api, serverBase = { settings.currentServer() }, isLocal = { local.localFile(it) != null })
}

/**
 * Opens the stream cache once per process, sized from the setting at that moment. The first use blocks on a settings
 * read, so it must not come from the main thread: the service opens it on an IO thread, and ExoPlayer on its own.
 */
@UnstableApi
@Singleton
class StreamCacheHolder @Inject constructor(
    @ApplicationContext private val context: Context,
    private val settings: PlayerSettings,
) {
    val cache: SimpleCache by lazy { openStreamCache(context, runBlocking { settings.streamCacheBytes() }) }

    /** The player's HTTP client: the app's, without error mapping or clock sampling. */
    fun client(base: OkHttpClient): OkHttpClient = base.forPlayback()
}


/**
 * Sign-out for the player: removes every cached stream and forgets the saved queue. Safe while the player is loaded:
 * a resource being read is dropped from the index, and ExoPlayer simply refetches it (ShellHost unloads the player
 * first anyway).
 */
@UnstableApi
@Singleton
class StreamCacheWiper @Inject constructor(
    private val holder: StreamCacheHolder,
    private val settings: PlayerSettings,
) : LocalWiper {
    override suspend fun wipe() {
        withContext(Dispatchers.IO) { runCatching { clearStreamCache(holder.cache) } }
        runCatching { settings.setMusicSession(null) }
    }
}

/** Removes every resource from [cache]. */
@UnstableApi
fun clearStreamCache(cache: SimpleCache) {
    cache.keys.toList().forEach { key -> runCatching { cache.removeResource(key) } }
}
