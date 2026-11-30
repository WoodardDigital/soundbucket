package com.woodarddigital.soundbucket.account

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.common.KitFact
import com.woodarddigital.soundbucket.common.KitSection
import com.woodarddigital.soundbucket.core.data.AuthRepository
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import dagger.hilt.android.lifecycle.HiltViewModel
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/**
 * The newest SoundBucket server this build of the app was tested against. Bump it when the app is checked against a newer
 * server. Only the major and minor number count: a patch release never raises the banner.
 */
const val MAX_TESTED_SERVER_VERSION = "0.1.0"

object ServerVersionPolicy {
    /** `major.minor` of [version] (`0.2.3`, `v0.2.3-rc.1`, `1.0`), or null when it is not a version. */
    internal fun majorMinor(version: String): Pair<Int, Int>? {
        val m = Regex("""^v?(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$""").matchEntire(version.trim()) ?: return null
        return m.groupValues[1].toInt() to m.groupValues[2].toInt()
    }

    /** True when [server] is a newer major.minor than [tested]. An unreadable version is never "newer" (no banner on a guess). */
    fun isNewerThanTested(server: String?, tested: String = MAX_TESTED_SERVER_VERSION): Boolean {
        val s = majorMinor(server ?: return false) ?: return false
        val t = majorMinor(tested) ?: return false
        return s.first > t.first || (s.first == t.first && s.second > t.second)
    }
}

/** What the About section shows. [serverVersion] is null while loading or when the server could not be asked. */
data class AboutInfo(
    val appVersion: String,
    val serverVersion: String? = null,
    val serverNewer: Boolean = false,
)

@HiltViewModel
class AboutViewModel @Inject constructor(
    @ApplicationContext context: Context,
    private val auth: AuthRepository,
) : ViewModel() {
    private val appVersion = runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull() ?: "unknown"
    private val _state = MutableStateFlow(AboutInfo(appVersion))
    val state: StateFlow<AboutInfo> = _state

    init {
        viewModelScope.launch {
            try {
                val v = auth.serverVersion()?.version
                _state.value = AboutInfo(appVersion, v, ServerVersionPolicy.isNewerThanTested(v))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Offline or unreachable: the app version still shows, the server line says it is unknown.
            }
        }
    }
}

object AboutTags {
    const val Banner = "about_banner"
    const val Section = "about_section"
}

/** The non-blocking banner shown when the server is newer than this app was tested with. */
@Composable
fun ServerNewerBanner(about: AboutInfo?, modifier: Modifier = Modifier) {
    if (about?.serverNewer == true) {
        SbBanner(
            "This server (${about.serverVersion}) is newer than this app was tested with. Everything should keep working; if something looks wrong, update SoundBucket for Android.",
            modifier.testTag(AboutTags.Banner), SbBannerKind.Info,
        )
    }
}

@Composable
fun AboutSection(about: AboutInfo) {
    KitSection("About", Modifier.testTag(AboutTags.Section)) {
        KitFact("App", about.appVersion)
        KitFact("Server", about.serverVersion ?: "Unknown")
        KitFact("Tested with server", "$MAX_TESTED_SERVER_VERSION and earlier")
    }
}
