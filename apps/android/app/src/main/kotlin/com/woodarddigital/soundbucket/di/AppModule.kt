package com.woodarddigital.soundbucket.di

import android.os.Build
import com.woodarddigital.soundbucket.core.data.DeviceNameProvider
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent

@Module
@InstallIn(SingletonComponent::class)
object AppModule {
    /** What the server lists under this device's session: `"<Build.MODEL> (Android)"`. */
    @Provides
    fun deviceName(): DeviceNameProvider = DeviceNameProvider { "${Build.MODEL} (Android)" }
}
