package com.woodarddigital.soundbucket.core.player

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.floatPreferencesKey
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

/** Repeat modes, as the web names them (`off -> all -> one`). */
enum class RepeatChoice(val wire: String) {
    Off("off"), All("all"), One("one");

    fun next(): RepeatChoice = when (this) { Off -> All; All -> One; One -> Off }

    companion object {
        fun of(wire: String?): RepeatChoice = entries.firstOrNull { it.wire == wire } ?: Off
    }
}

/**
 * Device-local player settings. Nothing here is synced (the web keeps speed, sleep, repeat and shuffle on the device too).
 * Skip intervals default to the web's fixed 15 s back and 30 s forward.
 */
class PlayerSettings(private val store: DataStore<Preferences>) {
    private val skipBack = longPreferencesKey("skip_back_ms")
    private val skipForward = longPreferencesKey("skip_forward_ms")
    private val cacheBytes = longPreferencesKey("stream_cache_bytes")
    private val defaultSpeed = floatPreferencesKey("default_speed")
    private val shuffle = booleanPreferencesKey("music_shuffle")
    private val repeat = stringPreferencesKey("music_repeat")
    private val musicSession = stringPreferencesKey("music_session")

    val skipBackMs: Flow<Long> = store.data.map { it[skipBack] ?: DEFAULT_SKIP_BACK_MS }
    val skipForwardMs: Flow<Long> = store.data.map { it[skipForward] ?: DEFAULT_SKIP_FORWARD_MS }
    val streamCacheBytes: Flow<Long> = store.data.map { it[cacheBytes] ?: DEFAULT_CACHE_BYTES }
    val musicShuffle: Flow<Boolean> = store.data.map { it[shuffle] ?: false }
    val musicRepeat: Flow<RepeatChoice> = store.data.map { RepeatChoice.of(it[repeat]) }

    suspend fun skipBackMs(): Long = skipBackMs.first()
    suspend fun skipForwardMs(): Long = skipForwardMs.first()
    suspend fun streamCacheBytes(): Long = streamCacheBytes.first()

    suspend fun setSkipIntervals(backMs: Long, forwardMs: Long) = store.edit {
        it[skipBack] = backMs.coerceIn(5_000, 120_000)
        it[skipForward] = forwardMs.coerceIn(5_000, 120_000)
    }

    /** Applies at the next start of the player service (the LRU evictor is sized when the cache opens). */
    suspend fun setStreamCacheBytes(bytes: Long) = store.edit { it[cacheBytes] = bytes.coerceAtLeast(MIN_CACHE_BYTES) }

    suspend fun setMusicModes(shuffleOn: Boolean, repeatMode: RepeatChoice) = store.edit {
        it[shuffle] = shuffleOn
        it[repeat] = repeatMode.wire
    }

    /** Speed for a book (`book:<id>`) or a show (`show:<podcastId>`), else the last speed used, else 1x. */
    suspend fun speedFor(key: String): Float {
        val prefs = store.data.first()
        return prefs[floatPreferencesKey("speed.$key")] ?: prefs[defaultSpeed] ?: 1f
    }

    suspend fun setSpeed(key: String, speed: Float) = store.edit {
        val v = speed.coerceIn(MIN_SPEED, MAX_SPEED)
        it[floatPreferencesKey("speed.$key")] = v
        it[defaultSpeed] = v
    }

    suspend fun musicSession(): String? = store.data.first()[musicSession]

    suspend fun setMusicSession(json: String?) = store.edit {
        if (json == null) it.remove(musicSession) else it[musicSession] = json
    }

    companion object {
        const val DEFAULT_SKIP_BACK_MS = 15_000L
        const val DEFAULT_SKIP_FORWARD_MS = 30_000L
        const val DEFAULT_CACHE_BYTES = 1L shl 30
        const val MIN_CACHE_BYTES = 64L shl 20
        const val MIN_SPEED = 0.5f
        const val MAX_SPEED = 3f
        val SPEEDS = listOf(0.5f, 0.75f, 1f, 1.1f, 1.25f, 1.5f, 1.75f, 2f, 2.5f, 3f)
    }
}
