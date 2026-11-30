package com.woodarddigital.soundbucket.core.network

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.runBlocking
import java.util.Base64

/** The device bearer token. Stored encrypted; a copy is kept in memory so the OkHttp thread never waits on disk. */
interface TokenStore {
    /** Emits whether a token is held; changes when one is saved or cleared. */
    val hasToken: Flow<Boolean>
    suspend fun token(): String?

    /** For OkHttp interceptors, which run on a worker thread. */
    fun tokenBlocking(): String?
    suspend fun save(token: String, expiresAt: Long)
    suspend fun clear()
    fun clearBlocking()
}

class DataStoreTokenStore(
    private val store: DataStore<Preferences>,
    private val cipher: SecretCipher,
) : TokenStore {
    private val tokenKey = stringPreferencesKey("token")
    private val expiresKey = longPreferencesKey("token_expires_at")

    @Volatile
    private var cached: String? = null

    @Volatile
    private var loaded = false

    override val hasToken: Flow<Boolean> = store.data.map { decode(it[tokenKey]) != null }

    override suspend fun token(): String? {
        if (loaded) return cached
        return decode(store.data.first()[tokenKey]).also {
            cached = it
            loaded = true
        }
    }

    override fun tokenBlocking(): String? = if (loaded) cached else runBlocking { token() }

    override suspend fun save(token: String, expiresAt: Long) {
        val sealed = Base64.getEncoder().encodeToString(cipher.encrypt(token.toByteArray(Charsets.UTF_8)))
        store.edit {
            it[tokenKey] = sealed
            it[expiresKey] = expiresAt
        }
        cached = token
        loaded = true
    }

    override suspend fun clear() {
        cached = null
        loaded = true
        store.edit {
            it.remove(tokenKey)
            it.remove(expiresKey)
        }
    }

    override fun clearBlocking() = runBlocking { clear() }

    /** A value that cannot be decrypted (a wiped Keystore, a restored backup) counts as no token. */
    private fun decode(sealed: String?): String? {
        if (sealed.isNullOrEmpty()) return null
        return runCatching {
            String(cipher.decrypt(Base64.getDecoder().decode(sealed)), Charsets.UTF_8)
        }.getOrNull()
    }
}
