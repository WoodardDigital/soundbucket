package com.woodarddigital.soundbucket.core.download

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

/** When finished podcast episodes are removed from the phone (the web's "Remove finished podcast episodes"). */
enum class RemoveFinished(val key: String, val label: String, val afterMs: Long?) {
    NEVER("never", "Never", null),
    NOW("now", "Right away", 0),
    DAY("1d", "After a day", 24L * 3_600_000),
    WEEK("7d", "After a week", 7L * 24 * 3_600_000),
    ;

    companion object {
        fun of(key: String?): RemoveFinished = entries.firstOrNull { it.key == key } ?: NEVER
    }
}

/**
 * Device-local download settings (never synced).
 *
 * - [wifiOnly]: downloads wait for an unmetered network (default on).
 * - [chargingOnly]: the auto-download job runs only while charging (default on).
 * - [capBytes]: the most the downloads may use; 0 means no cap. Downloads and rules never go past it.
 * - [externalStorage]: new files go to the app's folder on external storage when there is one.
 */
data class DownloadSettingsSnapshot(
    val wifiOnly: Boolean = true,
    val chargingOnly: Boolean = true,
    val capBytes: Long = 0,
    val externalStorage: Boolean = false,
    val removeFinished: RemoveFinished = RemoveFinished.NEVER,
    val lastRulesRunAt: Long = 0,
)

class DownloadSettings(private val store: DataStore<Preferences>) {
    private val wifi = booleanPreferencesKey("wifi_only")
    private val charging = booleanPreferencesKey("charging_only")
    private val cap = longPreferencesKey("cap_bytes")
    private val external = booleanPreferencesKey("external_storage")
    private val removeFinishedKey = stringPreferencesKey("remove_finished")
    private val lastRun = longPreferencesKey("rules_last_run")

    val snapshot: Flow<DownloadSettingsSnapshot> = store.data.map {
        DownloadSettingsSnapshot(
            wifiOnly = it[wifi] ?: true,
            chargingOnly = it[charging] ?: true,
            capBytes = it[cap] ?: 0,
            externalStorage = it[external] ?: false,
            removeFinished = RemoveFinished.of(it[removeFinishedKey]),
            lastRulesRunAt = it[lastRun] ?: 0,
        )
    }

    suspend fun current(): DownloadSettingsSnapshot = snapshot.first()

    suspend fun setWifiOnly(value: Boolean) { store.edit { it[wifi] = value } }
    suspend fun setChargingOnly(value: Boolean) { store.edit { it[charging] = value } }
    suspend fun setCapBytes(value: Long) { store.edit { it[cap] = value.coerceAtLeast(0) } }
    suspend fun setExternalStorage(value: Boolean) { store.edit { it[external] = value } }
    suspend fun setRemoveFinished(value: RemoveFinished) { store.edit { it[removeFinishedKey] = value.key } }
    suspend fun markRulesRun(at: Long) { store.edit { it[lastRun] = at } }
}
