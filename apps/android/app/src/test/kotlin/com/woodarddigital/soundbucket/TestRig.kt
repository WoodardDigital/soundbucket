package com.woodarddigital.soundbucket

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import com.woodarddigital.soundbucket.core.data.AuthRepository
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.SessionEvents
import com.woodarddigital.soundbucket.core.network.SoundBucketApi
import com.woodarddigital.soundbucket.core.network.TokenStore
import com.woodarddigital.soundbucket.core.network.buildApi
import com.woodarddigital.soundbucket.core.network.buildOkHttpClient
import com.woodarddigital.soundbucket.core.network.normalizeServerUrl
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer

/** A token store that lives in memory; the encrypted one is covered in :core:network. */
class FakeTokenStore : TokenStore {
    private val value = MutableStateFlow<String?>(null)
    override val hasToken: Flow<Boolean> = value.map { it != null }
    override suspend fun token() = value.value
    override fun tokenBlocking() = value.value
    override suspend fun save(token: String, expiresAt: Long) { value.value = token }
    override suspend fun clear() { value.value = null }
    override fun clearBlocking() { value.value = null }
}

/** The real network stack and repository, pointed at a MockWebServer. */
class Rig(dir: File) {
    val server = MockWebServer().apply { start() }
    val tokens = FakeTokenStore()
    val settings = ClientSettings(
        PreferenceDataStoreFactory.create(scope = CoroutineScope(Dispatchers.IO + SupervisorJob())) { File(dir, "settings.preferences_pb") },
    )
    val events = SessionEvents()
    val api: SoundBucketApi = buildApi(buildOkHttpClient(tokens, settings, events))
    val auth = AuthRepository(api, tokens, settings, com.woodarddigital.soundbucket.core.data.AccountGuard.None) { "Pixel 9 (Android)" }

    init {
        runBlocking { settings.setServer(normalizeServerUrl(server.url("/").toString())!!) }
    }

    fun json(code: Int, body: String) =
        MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body)

    fun shutdown() = server.shutdown()

    companion object {
        const val SESSION = """{"user":{"id":"u1","username":"alice","displayName":"Alice","isAdmin":false,"totpEnabled":false},
            "mfaSetupRequired":false,"expiresAt":1767225600000,"token":"tok-1"}"""
        const val RESTRICTED = """{"user":{"id":"u1","username":"alice","displayName":null,"isAdmin":true,"totpEnabled":false},
            "mfaSetupRequired":true,"expiresAt":1767225600000,"token":"tok-r"}"""
    }
}
