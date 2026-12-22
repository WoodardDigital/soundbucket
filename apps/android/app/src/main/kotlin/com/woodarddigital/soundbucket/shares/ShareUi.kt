package com.woodarddigital.soundbucket.shares

import androidx.compose.runtime.staticCompositionLocalOf
import com.woodarddigital.soundbucket.core.player.PlayerState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/**
 * What the share sheet needs to know about the thing being shared. [durationMs] is the whole item (a book's is the whole
 * book). [coverId] and [coverHash] draw the cover.
 */
data class ShareTarget(
    val kind: ShareKind,
    val id: String,
    val title: String,
    val subtitle: String,
    val durationMs: Long,
    val coverId: String? = null,
    val coverHash: String? = null,
)

/**
 * What a screen needs to offer Share: whether to show it at all, and "open the sheet for this". Screens read it from
 * [LocalShareUi] (as they read the player from `LocalPlayerUi`), so no screen constructor changes and screenshot tests
 * get one that shows nothing.
 */
interface ShareUi {
    /** False while the server has sharing off (or is not known yet): hide every Share action. */
    val enabled: StateFlow<Boolean>

    fun open(target: ShareTarget)

    /** Shares what the player has loaded (the player screen's button). Does nothing when nothing is loaded. */
    fun openLoaded(state: PlayerState)
}

object NoShareUi : ShareUi {
    override val enabled: StateFlow<Boolean> = MutableStateFlow(false)
    override fun open(target: ShareTarget) = Unit
    override fun openLoaded(state: PlayerState) = Unit
}

val LocalShareUi = staticCompositionLocalOf<ShareUi> { NoShareUi }
