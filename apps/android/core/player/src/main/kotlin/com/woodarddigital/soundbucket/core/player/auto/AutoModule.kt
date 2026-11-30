package com.woodarddigital.soundbucket.core.player.auto

import android.content.Context
import dagger.Binds
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
abstract class AutoBindsModule {
    @Binds abstract fun source(impl: RoomAutoLibrarySource): AutoLibrarySource
}

@Module
@InstallIn(SingletonComponent::class)
object AutoProvidesModule {
    @Provides @Singleton
    fun coverUris(@ApplicationContext context: Context): CoverUris = CoverUris(CoverUris.authorityOf(context.packageName))

    @Provides @Singleton
    fun icons(@ApplicationContext context: Context): AutoIcons = AutoIcons(context.packageName)
}
