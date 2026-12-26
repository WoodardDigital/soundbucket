package com.woodarddigital.soundbucket.di

import android.os.Build
import com.woodarddigital.soundbucket.auth.CredentialManagerPasskeys
import com.woodarddigital.soundbucket.core.data.DeviceNameProvider
import com.woodarddigital.soundbucket.core.data.PasskeyAuthenticator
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

    /** Passkeys through the platform Credential Manager (Android 14+); view models see only the interface. */
    @Provides
    fun passkeys(impl: CredentialManagerPasskeys): PasskeyAuthenticator = impl
}
