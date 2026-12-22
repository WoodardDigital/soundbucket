package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.TokenStore
import dagger.Binds
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import dagger.multibindings.IntoSet
import dagger.multibindings.Multibinds
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
abstract class DataBindsModule {
    @Binds abstract fun me(impl: RoomMeRepository): MeRepository
    @Binds abstract fun books(impl: RoomBooksRepository): BooksRepository
    @Binds abstract fun sermons(impl: RoomSermonsRepository): SermonsRepository
    @Binds abstract fun music(impl: RoomMusicRepository): MusicRepository
    @Binds abstract fun podcasts(impl: RoomPodcastsRepository): PodcastsRepository
    @Binds abstract fun search(impl: NetworkSearchRepository): SearchRepository
    @Binds abstract fun skip(impl: RoomSkipRepository): SkipRepository
    @Binds abstract fun outboxWriter(impl: RoomOutboxWriter): OutboxWriter
    @Binds abstract fun libraryWriter(impl: RoomLibraryWriter): LibraryWriter
    @Binds abstract fun libraryOnline(impl: NetworkLibraryOnline): LibraryOnline
    @Binds abstract fun opFlusher(impl: RoomOpFlusher): OpFlusher
    @Binds abstract fun syncTrigger(impl: SyncScheduler): SyncTrigger
    @Binds abstract fun accountGuard(impl: IdentityAccountGuard): AccountGuard
    @Binds abstract fun homeLayout(impl: NetworkHomeLayoutRepository): HomeLayoutRepository
    @Binds @IntoSet abstract fun homeLayoutWiper(impl: NetworkHomeLayoutRepository): LocalWiper
    @Binds abstract fun shares(impl: NetworkSharesRepository): SharesRepository
    @Binds abstract fun requestsSeen(impl: RoomRequestsSeen): RequestsSeen

    /** Contributed by the modules that keep per-account files or work (downloads, stream cache). */
    @Multibinds abstract fun wipers(): Set<LocalWiper>
}

@Module
@InstallIn(SingletonComponent::class)
object DataProvidesModule {
    @Provides
    @Singleton
    fun timeProvider(): TimeProvider = SystemTimeProvider

    @Provides
    @Singleton
    fun deviceIds(settings: ClientSettings): DeviceIdProvider = DeviceIdProvider { settings.deviceId() }

    @Provides
    @Singleton
    fun syncGate(tokens: TokenStore, settings: ClientSettings): SyncGate = DefaultSyncGate(tokens, settings)

    @Provides
    @Singleton
    fun identityStore(settings: ClientSettings): AccountIdentityStore = SettingsAccountIdentityStore(settings)

    @Provides
    @Singleton
    fun syncLogger(): SyncLogger = AndroidSyncLogger()
}
