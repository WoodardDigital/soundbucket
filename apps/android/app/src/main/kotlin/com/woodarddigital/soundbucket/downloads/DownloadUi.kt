package com.woodarddigital.soundbucket.downloads

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleEntity
import com.woodarddigital.soundbucket.core.download.AutoDownloader
import com.woodarddigital.soundbucket.core.download.DownloadManager
import com.woodarddigital.soundbucket.core.download.DownloadMessages
import com.woodarddigital.soundbucket.core.download.DownloadSettings
import com.woodarddigital.soundbucket.core.download.DownloadStatus
import com.woodarddigital.soundbucket.core.download.NoRoomReason
import com.woodarddigital.soundbucket.core.download.StartResult
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch

/**
 * What a screen needs for downloads: the status of one book, album, playlist, Liked songs or episode, the actions, and the
 * auto-download rule for it. Screens read it from [LocalDownloadUi] (as they read the player from `LocalPlayerUi`), so no
 * screen's view model changes, and screenshot tests supply a fake.
 *
 * [kind] is a `DownloadKind` and [targetId] the item's id (ignored for Liked songs).
 */
interface DownloadUi {
    fun status(kind: String, targetId: String): Flow<DownloadStatus>
    fun rule(ruleId: String): Flow<AutoRuleEntity?>
    fun start(kind: String, targetId: String)
    fun cancel(kind: String, targetId: String)
    fun retry(kind: String, targetId: String)
    fun remove(kind: String, targetId: String)
    fun update(kind: String, targetId: String)
    fun setRule(rule: AutoRuleEntity)
    fun clearRule(ruleId: String)
}

/** The default: nothing is downloadable, nothing happens. */
object NoDownloadUi : DownloadUi {
    override fun status(kind: String, targetId: String): Flow<DownloadStatus> = flowOf(DownloadStatus.None)
    override fun rule(ruleId: String): Flow<AutoRuleEntity?> = flowOf(null)
    override fun start(kind: String, targetId: String) = Unit
    override fun cancel(kind: String, targetId: String) = Unit
    override fun retry(kind: String, targetId: String) = Unit
    override fun remove(kind: String, targetId: String) = Unit
    override fun update(kind: String, targetId: String) = Unit
    override fun setRule(rule: AutoRuleEntity) = Unit
    override fun clearRule(ruleId: String) = Unit
}

val LocalDownloadUi = staticCompositionLocalOf<DownloadUi> { NoDownloadUi }

@Composable
fun DownloadUi.collectStatus(kind: String, targetId: String): State<DownloadStatus> =
    remember(this, kind, targetId) { status(kind, targetId) }.collectAsState(DownloadStatus.None)

@Composable
fun DownloadUi.collectRule(ruleId: String): State<AutoRuleEntity?> =
    remember(this, ruleId) { rule(ruleId) }.collectAsState(null)

/** The message a refused start shows, or null when it started. */
fun StartResult.message(): String? = when (this) {
    StartResult.Started, StartResult.AlreadyDownloaded, StartResult.AlreadyRunning -> null
    StartResult.NotAllowed -> DownloadMessages.FORBIDDEN
    StartResult.Unavailable -> "Can't download right now. Check your connection."
    is StartResult.NoRoom -> when (why) {
        NoRoomReason.CAP -> DownloadMessages.OVER_CAP
        NoRoomReason.DISK -> DownloadMessages.NO_SPACE
        NoRoomReason.UNKNOWN_SPACE -> DownloadMessages.SPACE_UNKNOWN
    }
}

/** The real [DownloadUi]: the download manager and the rules. Runs on its own scope so a screen leaving never cancels a start. */
@Singleton
class AppDownloadUi @Inject constructor(
    @ApplicationContext private val context: Context,
    private val manager: DownloadManager,
    private val auto: AutoDownloader,
    private val settings: DownloadSettings,
) : DownloadUi {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    override fun status(kind: String, targetId: String) = manager.status(kind, targetId)
    override fun rule(ruleId: String) = auto.observeRule(ruleId)

    override fun start(kind: String, targetId: String) {
        scope.launch { manager.start(kind, targetId).message()?.let(::toast) }
    }

    override fun cancel(kind: String, targetId: String) {
        scope.launch { manager.cancel(com.woodarddigital.soundbucket.core.download.groupId(kind, targetId)) }
    }

    override fun retry(kind: String, targetId: String) {
        scope.launch { manager.retry(com.woodarddigital.soundbucket.core.download.groupId(kind, targetId)) }
    }

    override fun remove(kind: String, targetId: String) {
        scope.launch { manager.remove(com.woodarddigital.soundbucket.core.download.groupId(kind, targetId)) }
    }

    override fun update(kind: String, targetId: String) {
        scope.launch { manager.update(com.woodarddigital.soundbucket.core.download.groupId(kind, targetId)).message()?.let(::toast) }
    }

    override fun setRule(rule: AutoRuleEntity) {
        scope.launch {
            auto.setRule(rule)
            // Evaluate once now (on Wi-Fi): a new rule that waits 12 hours for its first run feels broken.
            runCatching { auto.run(requireUnmetered = true) }
        }
    }

    override fun clearRule(ruleId: String) {
        scope.launch { auto.clearRule(ruleId) }
    }

    private fun toast(text: String) {
        Handler(Looper.getMainLooper()).post { Toast.makeText(context, text, Toast.LENGTH_SHORT).show() }
    }
}

/** Hands the singleton [AppDownloadUi] to the shell (a view model so Hilt builds it). */
@dagger.hilt.android.lifecycle.HiltViewModel
class DownloadUiViewModel @Inject constructor(val ui: AppDownloadUi) : androidx.lifecycle.ViewModel()
