package com.woodarddigital.soundbucket.downloads

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import com.woodarddigital.soundbucket.core.download.AutoDownloader
import com.woodarddigital.soundbucket.core.download.DownloadManager
import com.woodarddigital.soundbucket.core.download.DownloadSettings
import com.woodarddigital.soundbucket.core.download.DownloadStorage
import com.woodarddigital.soundbucket.core.download.RemoveFinished
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/**
 * The Downloads screen: every download grouped as the web does, the storage card, the settings and the auto-download
 * rules. When it opens online, finished albums, playlists and Liked songs are checked against the server (a changed one
 * shows "Update download", a deleted one "No longer on the server"). Removing one deletes its files; the manager keeps
 * files another download still lists.
 */
@HiltViewModel
class DownloadsViewModel @Inject constructor(
    private val manager: DownloadManager,
    private val settings: DownloadSettings,
    private val storage: DownloadStorage,
    private val auto: AutoDownloader,
    network: NetworkMonitor,
) : ViewModel() {

    /** Free space on the downloads' volume, read once per visit off the main thread. */
    private val free = MutableStateFlow<Long?>(null)

    val state: StateFlow<DownloadsUiState> = combine(
        manager.observeAll(),
        combine(manager.usedBytes(), free, ::Pair),
        settings.snapshot,
        auto.observeRules(),
        network.online,
    ) { groups, (used, freeBytes), s, rules, online ->
        sectionsOf(groups).copy(
            usedBytes = used,
            freeBytes = freeBytes,
            capBytes = s.capBytes,
            wifiOnly = s.wifiOnly,
            chargingOnly = s.chargingOnly,
            externalStorage = s.externalStorage,
            externalAvailable = storage.externalAvailable(),
            removeFinished = s.removeFinished,
            rules = rules,
            offline = !online,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), DownloadsUiState(loaded = false))

    init {
        viewModelScope.launch {
            runCatching { manager.reconcile() }
            // Unknown free space (-1) shows as no figure rather than a negative one.
            free.value = runCatching { storage.freeBytes() }.getOrNull()?.takeIf { it >= 0 }
        }
        viewModelScope.launch {
            val online = network.online.first()
            if (!online) return@launch
            manager.observeAll().first()
                .filter { it.state == DownloadState.COMPLETE && it.kind in FRESHNESS_KINDS }
                .forEach { runCatching { manager.checkFreshness(it.id) } }
        }
    }

    fun setWifiOnly(on: Boolean) = viewModelScope.launch {
        settings.setWifiOnly(on)
        manager.applyConstraints()
    }

    fun setChargingOnly(on: Boolean) = viewModelScope.launch {
        settings.setChargingOnly(on)
        auto.reconcileSchedule()
    }

    fun setCap(bytes: Long) = viewModelScope.launch { settings.setCapBytes(bytes) }

    fun setExternal(on: Boolean) = viewModelScope.launch { settings.setExternalStorage(on) }

    fun setRemoveFinished(value: RemoveFinished) = viewModelScope.launch { settings.setRemoveFinished(value) }

    fun cancel(id: String) = viewModelScope.launch { manager.cancel(id) }
    fun retry(id: String) = viewModelScope.launch { manager.retry(id) }
    fun remove(id: String) = viewModelScope.launch { manager.remove(id) }
    fun update(id: String) = viewModelScope.launch { manager.update(id) }
    fun removeAll() = viewModelScope.launch { manager.removeAll() }
    fun clearRule(id: String) = viewModelScope.launch { auto.clearRule(id) }

    private companion object {
        val FRESHNESS_KINDS = setOf(DownloadKind.ALBUM, DownloadKind.PLAYLIST, DownloadKind.LIKED)
    }
}
