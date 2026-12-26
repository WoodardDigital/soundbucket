package com.woodarddigital.soundbucket.core.network

import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import javax.inject.Qualifier
import javax.inject.Singleton
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient

/** Marks the OkHttp client with long timeouts that part uploads use. */
@Qualifier
@Retention(AnnotationRetention.BINARY)
annotation class UploadClient

/** Hilt bindings for the A5 services (kept apart from [NetworkModule] so the phases do not edit the same file). */
@Module
@InstallIn(SingletonComponent::class)
object ManagementNetworkModule {
    @Provides @Singleton
    fun accountApi(client: OkHttpClient, json: Json): AccountApi = buildAccountApi(client, json)

    @Provides @Singleton
    fun adminApi(client: OkHttpClient, json: Json): AdminApi = buildAdminApi(client, json)

    @Provides @Singleton
    fun uploadsApi(client: OkHttpClient, json: Json): UploadsApi = buildUploadsApi(client, json)

    @Provides @Singleton @UploadClient
    fun uploadClient(client: OkHttpClient): OkHttpClient = client.forUploads()

    @Provides @Singleton @UploadClient
    fun partApi(@UploadClient client: OkHttpClient, json: Json): UploadsApi = buildUploadsApi(client, json)

    @Provides @Singleton
    fun driveApi(client: OkHttpClient, json: Json): DriveApi = buildDriveApi(client, json)

    @Provides @Singleton
    fun requestsManageApi(client: OkHttpClient, json: Json): RequestsManageApi = buildRequestsManageApi(client, json)

    @Provides @Singleton
    fun sharesApi(client: OkHttpClient, json: Json): SharesApi = buildSharesApi(client, json)

    @Provides @Singleton
    fun passkeyApi(client: OkHttpClient, json: Json): PasskeyApi = buildPasskeyApi(client, json)
}
