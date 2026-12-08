package com.woodarddigital.soundbucket.core.download

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.preferencesDataStore
import com.woodarddigital.soundbucket.core.model.ClientErrorReport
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
import java.util.concurrent.atomic.AtomicInteger
import javax.inject.Singleton
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient

private val Context.downloadDataStore: DataStore<Preferences> by preferencesDataStore("downloads")

@Module
@InstallIn(SingletonComponent::class)
abstract class DownloadBindsModule {
    @Binds abstract fun scheduler(impl: WorkDownloadScheduler): DownloadScheduler
    @Binds abstract fun sources(impl: RoomDownloadSources): DownloadSources
    @Binds abstract fun covers(impl: CoilCoverPrefetcher): CoverPrefetcher
    @Binds abstract fun segments(impl: RepositorySegmentPrefetcher): SegmentPrefetcher
    @Binds abstract fun refresher(impl: RepositorySourceRefresher): SourceRefresher
    @Binds @IntoSet abstract fun wiper(impl: DownloadWiper): LocalWiper
}

@Module
@InstallIn(SingletonComponent::class)
object DownloadProvidesModule {
    @Provides
    @Singleton
    fun settings(@ApplicationContext context: Context): DownloadSettings = DownloadSettings(context.downloadDataStore)

    @Provides
    @Singleton
    fun storage(@ApplicationContext context: Context, settings: DownloadSettings): DownloadStorage = DownloadStorage(context, settings)

    /** The player's client: the app's, with a 4xx left as a status (no error mapping) and the bearer on our origin only. */
    @Provides
    @Singleton
    fun downloader(client: OkHttpClient): FileDownloader = FileDownloader(client.forPlayback())

    @Provides
    @Singleton
    fun preparer(client: OkHttpClient): AudioPreparer = AudioPreparer(client.forPlayback())

    @Provides
    @Singleton
    fun gate(): DownloadGate = DownloadGate()

    @Provides
    fun sleeper(): Sleeper = CoroutineSleeper

    @Provides
    @Singleton
    fun network(@ApplicationContext context: Context): NetworkGate = AndroidNetworkGate(context)

    /** At most 25 reports per run, like the web page and the player; a failed report is dropped. */
    @Provides
    @Singleton
    fun reporter(api: PlaybackApi, @ApplicationContext context: Context): DownloadErrorReporter {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val sent = AtomicInteger()
        val version = runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull() ?: "android"
        return DownloadErrorReporter { target, code, via ->
            if (sent.incrementAndGet() <= 25) {
                scope.launch {
                    runCatching {
                        api.clientError(
                            ClientErrorReport(
                                kind = "download", message = "Download failed: $code".take(500), page = "/library/downloads",
                                appVersion = version.take(64), context = mapOf("target" to target, "via" to via, "error" to code),
                            ),
                        )
                    }
                }
            }
        }
    }
}
