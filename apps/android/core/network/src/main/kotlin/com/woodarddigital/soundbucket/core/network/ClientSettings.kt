package com.woodarddigital.soundbucket.core.network

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import java.util.UUID
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.runBlocking
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** The server the login screen suggests, set at build time (`SB_DEFAULT_SERVER_URL`); empty when the build sets none. */
val DEFAULT_SERVER_URL: String = BuildConfig.DEFAULT_SERVER_URL

/** Release builds talk https only. Debug builds may reach a local dev server over http (the login screen then warns). */
val CLEARTEXT_SERVERS_ALLOWED: Boolean = BuildConfig.DEBUG

/** True for a server URL that is not https, which only a debug build accepts. */
fun HttpUrl.isCleartext(): Boolean = !isHttps

/**
 * Turns what a person typed into a server base URL, or null when it cannot be one. An `http://` address is rejected
 * unless [allowCleartext] (debug builds only by default).
 */
fun normalizeServerUrl(input: String, allowCleartext: Boolean = CLEARTEXT_SERVERS_ALLOWED): HttpUrl? {
    var s = input.trim()
    if (s.isEmpty()) return null
    if (!s.contains("://")) s = "https://$s"
    val url = s.toHttpUrlOrNull() ?: return null
    if (!url.isHttps && !allowCleartext) return null
    if (url.username.isNotEmpty() || url.password.isNotEmpty() || url.query != null || url.fragment != null) return null
    // Keep an optional path prefix (a server behind a reverse proxy sub-path), without a trailing slash.
    return url.newBuilder().encodedPath(url.encodedPath.trimEnd('/').ifEmpty { "/" }).build()
}

/** The base URL as a string with no trailing slash: `https://host[:port][/prefix]`. */
fun HttpUrl.asBase(): String = toString().trimEnd('/')

/** Plain (not secret) device settings: the server, this install's id and the last theme choice. */
class ClientSettings(private val store: DataStore<Preferences>) {
    private val serverKey = stringPreferencesKey("server_url")
    private val deviceKey = stringPreferencesKey("device_id")
    private val themeKey = stringPreferencesKey("theme")
    private val schemeKey = stringPreferencesKey("scheme")
    private val identityUserKey = stringPreferencesKey("identity_user")
    private val identityServerKey = stringPreferencesKey("identity_server")

    @Volatile
    private var cachedServer: HttpUrl? = null

    @Volatile
    private var serverLoaded = false

    val serverUrl: Flow<HttpUrl?> = store.data.map { it[serverKey]?.let(::normalizeServerUrl) }

    suspend fun currentServer(): HttpUrl? {
        if (serverLoaded) return cachedServer
        return serverUrl.first().also {
            cachedServer = it
            serverLoaded = true
        }
    }

    /** For interceptors, which run on a worker thread. */
    fun currentServerBlocking(): HttpUrl? = if (serverLoaded) cachedServer else runBlocking { currentServer() }

    suspend fun setServer(url: HttpUrl) {
        store.edit { it[serverKey] = url.asBase() }
        cachedServer = url
        serverLoaded = true
    }

    suspend fun clearServer() {
        store.edit { it.remove(serverKey) }
        cachedServer = null
        serverLoaded = true
    }

    /** A random UUID created on first use. It goes with every progress write, as on the web. */
    suspend fun deviceId(): String {
        store.data.first()[deviceKey]?.let { return it }
        var created = ""
        store.edit { prefs ->
            created = prefs[deviceKey] ?: UUID.randomUUID().toString().also { prefs[deviceKey] = it }
        }
        return created
    }

    /** The last theme choice, for screens shown while signed out. Values are the API's: modern|classic, light|dark|system. */
    val themeChoice: Flow<Pair<String?, String?>> = store.data.map { it[themeKey] to it[schemeKey] }

    suspend fun saveThemeChoice(theme: String, scheme: String) {
        store.edit {
            it[themeKey] = theme
            it[schemeKey] = scheme
        }
    }

    /** Whose data the local database holds: the signed-in user id and the server it came from, or null when unknown. */
    suspend fun identity(): Pair<String, String>? {
        val p = store.data.first()
        val user = p[identityUserKey] ?: return null
        val server = p[identityServerKey] ?: return null
        return user to server
    }

    suspend fun saveIdentity(userId: String, server: String) {
        store.edit {
            it[identityUserKey] = userId
            it[identityServerKey] = server
        }
    }

    suspend fun clearIdentity() {
        store.edit {
            it.remove(identityUserKey)
            it.remove(identityServerKey)
        }
    }
}
