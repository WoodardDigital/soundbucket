package com.woodarddigital.soundbucket

import android.app.Application
import androidx.hilt.work.HiltWorkerFactory
import androidx.work.Configuration
import coil3.ImageLoader
import coil3.PlatformContext
import coil3.SingletonImageLoader
import com.woodarddigital.soundbucket.core.data.SyncTriggers
import com.woodarddigital.soundbucket.core.download.DownloadTriggers
import dagger.hilt.android.HiltAndroidApp
import javax.inject.Inject

/**
 * - WorkManager starts on demand (the default initializer is removed in the manifest) so [HiltWorkerFactory] can build
 *   the sync and download workers with their dependencies.
 * - Coil's singleton loader is the one Hilt provides (`di/ImageModule.kt`), built on the app's OkHttpClient, so every
 *   `AsyncImage` and `SbCover` sends the bearer token to the configured server and shares the cover cache.
 */
@HiltAndroidApp
class SoundBucketApp : Application(), Configuration.Provider, SingletonImageLoader.Factory {
    @Inject lateinit var workerFactory: HiltWorkerFactory

    // Lazy: the loader needs the OkHttpClient, which is not worth building until the first cover is drawn.
    @Inject lateinit var imageLoader: dagger.Lazy<ImageLoader>

    /** Credential Manager needs the activity on screen to show its passkey sheet. */
    @Inject lateinit var currentActivity: com.woodarddigital.soundbucket.auth.CurrentActivity

    override val workManagerConfiguration: Configuration
        get() = Configuration.Builder().setWorkerFactory(workerFactory).build()

    override fun newImageLoader(context: PlatformContext): ImageLoader = imageLoader.get()

    override fun onCreate() {
        super.onCreate()
        registerActivityLifecycleCallbacks(currentActivity)
        SyncTriggers.install(this)
        DownloadTriggers.install(this)
    }
}
