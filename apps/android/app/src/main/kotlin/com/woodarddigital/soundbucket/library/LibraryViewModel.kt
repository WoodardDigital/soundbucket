package com.woodarddigital.soundbucket.library

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.AccountRepository
import com.woodarddigital.soundbucket.core.data.DriveReturn
import com.woodarddigital.soundbucket.core.data.DriveReturns
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.RequestsRepository
import com.woodarddigital.soundbucket.core.download.DownloadManager
import com.woodarddigital.soundbucket.core.model.RequestStatus
import com.woodarddigital.soundbucket.core.model.RequestsConfig
import com.woodarddigital.soundbucket.core.model.StorageSummary
import com.woodarddigital.soundbucket.core.network.userMessage
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** What the Library screen shows. Every row is decided here, so the screen only draws. */
data class LibraryUiState(
    val loaded: Boolean = false,
    val role: LibraryRole = LibraryRole.Listener,
    val isAdmin: Boolean = false,
    val downloadedBytes: Long = 0,
    val uploadRow: UploadRow = UploadRow.Hidden,
    val showDrive: Boolean = false,
    val showMyRequests: Boolean = false,
    val showApproverRequests: Boolean = false,
    val pendingApprovals: Int = 0,
    /** My requests that became ready since My requests was last opened. */
    val readyRequests: Int = 0,
    val storage: StorageSummary? = null,
    val storageError: String? = null,
    val offline: Boolean = false,
    /** Set when the browser returned from a Drive connect: the Library screen opens Drive. */
    val driveReturn: DriveReturn? = null,
)

@HiltViewModel
class LibraryViewModel @Inject constructor(
    private val me: MeRepository,
    private val account: AccountRepository,
    private val requests: RequestsRepository,
    downloads: DownloadManager,
    network: NetworkMonitor,
    private val driveReturns: DriveReturns,
) : ViewModel() {
    private val extras = MutableStateFlow(Extras())

    private data class Extras(
        val config: RequestsConfig? = null,
        val pending: Int = 0,
        val storage: StorageSummary? = null,
        val storageError: String? = null,
    )

    val state: StateFlow<LibraryUiState> = combine(
        me.snapshot, downloads.usedBytes(), extras, network.online, driveReturns.pending,
    ) { snap, used, extra, online, driveReturn -> build(snap, used, extra, online, driveReturn) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), LibraryUiState())

    init {
        refresh()
    }

    /** Loads what the screen needs from the server: the account, the request config and the storage summary. Offline: skipped. */
    fun refresh() {
        viewModelScope.launch {
            me.refresh()
            val snap = me.current()
            val config = try {
                requests.config()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                extras.value.config
            }
            val pending = if (config?.canApprove == true) {
                runCatching { requests.list(mine = false, status = RequestStatus.PENDING, limit = 50).requests.size }.getOrDefault(0)
            } else 0
            extras.update { it.copy(config = config, pending = pending) }
            try {
                val storage = account.storage()
                extras.update { it.copy(storage = storage, storageError = null) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (snap.loaded) extras.update { it.copy(storageError = e.userMessage()) }
            }
        }
    }

    fun driveReturnHandled() = driveReturns.consume()

    private fun build(snap: MeSnapshot, used: Long, extra: Extras, online: Boolean, driveReturn: DriveReturn?): LibraryUiState {
        val config = extra.config
        return LibraryUiState(
            loaded = snap.loaded,
            role = roleOf(snap),
            isAdmin = snap.user?.isAdmin == true,
            downloadedBytes = used,
            uploadRow = uploadRowOf(snap),
            showDrive = snap.driveAvailable,
            showMyRequests = snap.requestsAvailable,
            showApproverRequests = config?.enabled == true && config.canApprove == true,
            pendingApprovals = extra.pending,
            storage = extra.storage,
            storageError = extra.storageError,
            offline = !online,
            driveReturn = driveReturn,
        )
    }
}
