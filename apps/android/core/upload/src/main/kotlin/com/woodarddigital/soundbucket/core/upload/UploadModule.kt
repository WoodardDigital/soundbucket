package com.woodarddigital.soundbucket.core.upload

import android.content.Context
import com.woodarddigital.soundbucket.core.data.LocalWiper
import com.woodarddigital.soundbucket.core.network.UploadClient
import com.woodarddigital.soundbucket.core.network.UploadsApi
import dagger.Binds
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import dagger.multibindings.IntoSet
import java.io.File
import javax.inject.Inject
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
abstract class UploadBindsModule {
    @Binds abstract fun scheduler(impl: WorkUploadScheduler): UploadScheduler
    @Binds @IntoSet abstract fun wiper(impl: UploadWiper): LocalWiper
}

@Module
@InstallIn(SingletonComponent::class)
object UploadProvidesModule {
    @Provides
    @Singleton
    fun source(@ApplicationContext context: Context): UploadSource = ContentUriSource(context)

    @Provides
    @Singleton
    fun manifests(@ApplicationContext context: Context): UploadManifestStore = FileManifestStore(File(context.filesDir, "uploads"))

    /** The engine uses the long-timeout client: a 50 MiB part can take minutes on a phone. */
    @Provides
    @Singleton
    fun engine(
        @UploadClient api: UploadsApi,
        source: UploadSource,
        store: UploadManifestStore,
        tracker: UploadTracker,
    ): UploadEngine = UploadEngine(api, source, store, tracker)
}

/** Signing out forgets any unfinished upload this phone remembered (the server discards the session on its own). */
class UploadWiper @Inject constructor(private val store: UploadManifestStore, private val tracker: UploadTracker) : LocalWiper {
    override suspend fun wipe() {
        store.all().forEach { store.delete(it.sessionId) }
        tracker.states.value.keys.forEach { tracker.clear(it) }
    }
}
