package com.woodarddigital.soundbucket.account

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.auth.QrCode
import com.woodarddigital.soundbucket.auth.copySensitive
import com.woodarddigital.soundbucket.common.KitChoiceRow
import com.woodarddigital.soundbucket.common.KitConfirmDialog
import com.woodarddigital.soundbucket.common.KitFact
import com.woodarddigital.soundbucket.common.KitPill
import com.woodarddigital.soundbucket.common.KitSection
import com.woodarddigital.soundbucket.common.KitSwitchRow
import com.woodarddigital.soundbucket.common.KitTextAction
import com.woodarddigital.soundbucket.common.StepUpDialog
import com.woodarddigital.soundbucket.core.data.StepUpProof
import com.woodarddigital.soundbucket.core.data.LibraryKind
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.designsystem.SbErrorBanner
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbProgressBar
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatBytes
import com.woodarddigital.soundbucket.core.designsystem.timeAgo
import com.woodarddigital.soundbucket.core.model.SessionInfo

object AccountTags {
    const val ThemeChoice = "account_theme"
    const val SchemeChoice = "account_scheme"
    const val HomeChoice = "account_home"
    const val Autoplay = "account_autoplay"
    const val PasswordSave = "account_password_save"
    const val EnableTotp = "account_enable_totp"
    const val DisableTotp = "account_disable_totp"
    const val Regenerate = "account_regenerate"
    const val SignOut = "account_sign_out"
    const val MyShares = "account_my_shares"
    fun libraryShown(id: String) = "account_library_shown_$id"
    const val AddPasskey = "account_add_passkey"
    const val PasskeyInstead = "account_passkey_instead"
    fun revoke(id: String) = "account_revoke_$id"
    fun renamePasskey(id: String) = "account_rename_passkey_$id"
    fun removePasskey(id: String) = "account_remove_passkey_$id"
}

class AccountActions(
    val onBack: () -> Unit = {},
    val onSetPreference: (Array<out Pair<String, Any?>>) -> Unit = {},
    /** Switch a library on (true) or off (false) for this account only. */
    val onSetLibraryShown: (String, Boolean) -> Unit = { _, _ -> },
    val onChangePassword: (String, String, String) -> Unit = { _, _, _ -> },
    val onOpenSheet: (TotpSheet?) -> Unit = {},
    val onBeginTotp: (String) -> Unit = {},
    val onConfirmTotp: (String) -> Unit = {},
    val onDisableTotp: (String, String) -> Unit = { _, _ -> },
    val onRegenerate: (String, String) -> Unit = { _, _ -> },
    val onRevoke: (String) -> Unit = {},
    val onSignOut: () -> Unit = {},
    val onMessageShown: () -> Unit = {},
    val onMyShares: () -> Unit = {},
    val onAddPasskey: () -> Unit = {},
    val onRenamePasskey: (String, String) -> Unit = { _, _ -> },
    val onRemovePasskey: (String) -> Unit = {},
    val onAddedPasskeyShown: () -> Unit = {},
    val onStepUpAnswer: (StepUpProof?) -> Unit = {},
    val onStepUpPasskey: () -> Unit = {},
    // "Use a passkey instead" of the password (and code) in the dialogs below.
    val onChangePasswordWithPasskey: (String, String) -> Unit = { _, _ -> },
    val onBeginTotpWithPasskey: () -> Unit = {},
    val onDisableTotpWithPasskey: () -> Unit = {},
    val onRegenerateWithPasskey: () -> Unit = {},
)

@Composable
fun AccountScreen(onBack: () -> Unit, onSignOut: () -> Unit, onMyShares: () -> Unit = {}, vm: AccountViewModel = hiltViewModel(), aboutVm: AboutViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    val actions = remember(vm, onBack, onSignOut, onMyShares) {
        AccountActions(
            onBack, { vm.setPreferences(*it) }, vm::setLibraryShown, vm::changePassword, vm::openSheet, vm::beginTotp, vm::confirmTotp,
            vm::disableTotp, vm::regenerateCodes, vm::revokeSession, onSignOut, vm::messageShown, onMyShares,
            onAddPasskey = vm::addPasskey, onRenamePasskey = vm::renamePasskey, onRemovePasskey = vm::removePasskey,
            onAddedPasskeyShown = vm::addedPasskeyShown, onStepUpAnswer = vm::answerStepUp, onStepUpPasskey = vm::useStepUpPasskey,
            onChangePasswordWithPasskey = vm::changePasswordWithPasskey, onBeginTotpWithPasskey = vm::beginTotpWithPasskey,
            onDisableTotpWithPasskey = vm::disableTotpWithPasskey, onRegenerateWithPasskey = vm::regenerateCodesWithPasskey,
        )
    }
    val about by aboutVm.state.collectAsStateWithLifecycle()
    AccountContent(state, actions, about = about)
}

@Composable
fun AccountContent(state: AccountUiState, actions: AccountActions, modifier: Modifier = Modifier, about: AboutInfo? = null) {
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.message) {
        state.message?.let {
            snackbar.showSnackbar(it)
            actions.onMessageShown()
        }
    }
    SbScreenScaffold("Account & security", modifier, onBack = actions.onBack) {
        val me = state.me
        if (!me.loaded) {
            SbLoading()
            return@SbScreenScaffold
        }
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (state.offline) SbBanner("Offline. Account changes need a connection.", kind = SbBannerKind.Offline)
            ServerNewerBanner(about)
            ThemeSection(state, actions)
            DefaultViewsSection(state, actions)
            LibrariesShownSection(state, actions)
            if (me.musicLibraries.isNotEmpty()) {
                KitSection("Playback") {
                    KitSwitchRow(
                        "Autoplay similar music", "When an album or playlist ends, keep playing similar songs.",
                        me.preferences.musicAutoplay ?: true, { actions.onSetPreference(arrayOf("musicAutoplay" to it)) },
                        enabled = !state.offline, tag = AccountTags.Autoplay,
                    )
                }
            }
            if (me.podcastLibraries.isNotEmpty()) com.woodarddigital.soundbucket.podcasts.SkipDefaultsSection()
            if (com.woodarddigital.soundbucket.shares.shareEnabled()) {
                KitSection("Sharing") {
                    com.woodarddigital.soundbucket.common.KitLinkRow(
                        "My shares", "Clips you shared by link. Copy, share again or revoke them.", actions.onMyShares,
                        trailing = { com.woodarddigital.soundbucket.core.designsystem.SbIconView(com.woodarddigital.soundbucket.core.designsystem.SbIcon.Chevron, SbTheme.colors.muted, size = 20.dp) },
                        tag = AccountTags.MyShares,
                    )
                }
            }
            PasswordSection(state, actions)
            if (state.showPasskeys) PasskeysSection(state, actions)
            TwoFactorSection(state, actions)
            QuotaSection(state)
            SessionsSection(state, actions)
            if (about != null) AboutSection(about)
            SbSecondaryButton("Sign out", actions.onSignOut, Modifier.padding(horizontal = 16.dp).testTag(AccountTags.SignOut))
        }
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
        TotpSheets(state, actions)
        state.stepUp?.let { StepUpDialog(it, actions.onStepUpAnswer, actions.onStepUpPasskey) }
    }
}

@Composable
private fun ThemeSection(state: AccountUiState, actions: AccountActions) {
    val prefs = state.me.preferences
    val theme = prefs.theme ?: "modern"
    KitSection("Theme") {
        KitChoiceRow(
            "Look", listOf("modern" to "Modern", "classic" to "Classic"), theme,
            { v -> v?.let { actions.onSetPreference(arrayOf("theme" to it)) } },
            enabled = !state.offline, tag = AccountTags.ThemeChoice,
        )
        if (theme == "classic") {
            KitChoiceRow(
                "Appearance", listOf("light" to "Light", "dark" to "Dark", "system" to "Match device"), prefs.classicScheme ?: "system",
                { v -> v?.let { actions.onSetPreference(arrayOf("classicScheme" to it)) } },
                enabled = !state.offline, tag = AccountTags.SchemeChoice,
            )
        }
    }
}

/**
 * "Libraries shown": a switch per library the account can reach. Off hides it from this account's own views only (the
 * server keeps access, grants and everything other members see); the switch follows what the server says, so a failed
 * save leaves it where it was.
 */
@Composable
private fun LibrariesShownSection(state: AccountUiState, actions: AccountActions) {
    val shown = state.me.libraries.map { it to true } + state.me.hiddenLibraries.map { it to false }
    if (shown.isEmpty()) return
    KitSection("Libraries shown") {
        Text("Hiding a library only affects this account. It does not change who has access.", color = SbTheme.colors.muted, fontSize = 13.sp)
        shown.sortedBy { it.first.name.lowercase() }.forEach { (lib, on) ->
            KitSwitchRow(lib.name, null, on, { actions.onSetLibraryShown(lib.id, it) }, enabled = !state.offline && !state.busy, tag = AccountTags.libraryShown(lib.id))
        }
        if (state.shownError != null) SbErrorBanner(state.shownError)
    }
}

@Composable
private fun DefaultViewsSection(state: AccountUiState, actions: AccountActions) {
    val me = state.me
    val prefs = me.preferences
    val kinds = buildList {
        add("all" to "Everything")
        if (me.bookLibraries.isNotEmpty()) add("books" to "Books")
        if (me.musicLibraries.isNotEmpty()) add("music" to "Music")
        if (me.podcastLibraries.isNotEmpty()) add("podcasts" to "Podcasts")
    }
    KitSection("Default views") {
        KitChoiceRow("Home opens on", kinds, prefs.homeFilter ?: "all", { v -> v?.let { actions.onSetPreference(arrayOf("homeFilter" to it)) } }, enabled = !state.offline, tag = AccountTags.HomeChoice)
        if (me.bookLibraries.size > 1) {
            KitChoiceRow(
                "Books library", listOf<Pair<String?, String>>(null to "All") + me.bookLibraries.map { it.id to it.name },
                me.defaultLibrary(LibraryKind.BOOK)?.id, { v -> actions.onSetPreference(arrayOf("booksLibrary" to v)) }, enabled = !state.offline,
            )
        }
        if (me.musicLibraries.size > 1) {
            KitChoiceRow(
                "Music library", listOf<Pair<String?, String>>(null to "All") + me.musicLibraries.map { it.id to it.name },
                me.defaultLibrary(LibraryKind.MUSIC)?.id, { v -> actions.onSetPreference(arrayOf("musicLibrary" to v)) }, enabled = !state.offline,
            )
        }
        if (me.musicLibraries.isNotEmpty()) {
            KitChoiceRow(
                "Music opens on",
                listOf("overview" to "Overview", "playlists" to "Playlists", "artists" to "Artists", "genres" to "Genres", "songs" to "Songs"),
                prefs.musicView ?: "overview", { v -> v?.let { actions.onSetPreference(arrayOf("musicView" to it)) } }, enabled = !state.offline,
            )
        }
    }
}

@Composable
private fun PasswordSection(state: AccountUiState, actions: AccountActions) {
    var current by remember { mutableStateOf("") }
    var new by remember { mutableStateOf("") }
    var confirm by remember { mutableStateOf("") }
    LaunchedEffect(state.passwordChanged) {
        if (state.passwordChanged) {
            current = ""; new = ""; confirm = ""
        }
    }
    KitSection("Change password") {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            SbTextField("Current password", current, { current = it }, password = true)
            SbTextField("New password", new, { new = it }, password = true, supporting = "12 to 256 characters, different from your username.")
            SbTextField("Confirm new password", confirm, { confirm = it }, password = true)
            if (state.error != null && state.sheet == null) SbErrorBanner(state.error)
            SbPrimaryButton(
                "Update password", { actions.onChangePassword(current, new, confirm) },
                Modifier.testTag(AccountTags.PasswordSave),
                enabled = current.isNotEmpty() && new.isNotEmpty() && confirm.isNotEmpty() && !state.offline, loading = state.busy,
            )
            if (state.canProveWithPasskey) {
                // A member who forgot the password but has a passkey can still set a new one.
                KitTextAction(
                    "Use a passkey instead of the current password", { actions.onChangePasswordWithPasskey(new, confirm) },
                    Modifier.testTag(AccountTags.PasskeyInstead),
                    enabled = new.isNotEmpty() && confirm.isNotEmpty() && !state.offline && !state.busy,
                )
            }
        }
    }
}

@Composable
private fun TwoFactorSection(state: AccountUiState, actions: AccountActions) {
    val on = state.me.user?.totpEnabled == true
    KitSection("Two-factor") {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Authenticator app", color = SbTheme.colors.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            KitPill(if (on) "On" else "Off", accent = on)
        }
        if (on) {
            KitTextAction("Regenerate recovery codes", { actions.onOpenSheet(TotpSheet.AskPasswordForCodes) }, Modifier.testTag(AccountTags.Regenerate), enabled = !state.offline)
            if (state.totpRequired) {
                Text("Your server requires two-factor, so it can't be turned off.", color = SbTheme.colors.muted, fontSize = 12.sp)
            } else {
                KitTextAction("Turn off two-factor", { actions.onOpenSheet(TotpSheet.Disable) }, Modifier.testTag(AccountTags.DisableTotp), danger = true, enabled = !state.offline)
            }
        } else {
            KitTextAction("Set up two-factor", { actions.onOpenSheet(TotpSheet.AskPasswordToEnable) }, Modifier.testTag(AccountTags.EnableTotp), enabled = !state.offline)
        }
    }
}

@Composable
private fun QuotaSection(state: AccountUiState) {
    val q = state.me.quota ?: return
    if (!(q.unlimited || (q.maxLibraries ?: 0) > 0 || (q.maxStorageBytes ?: 0) > 0 || q.usedBytes > 0 || q.ownedLibraries > 0)) return
    KitSection("Libraries and storage") {
        if (q.unlimited) {
            KitFact("Libraries", "No limit")
            KitFact("Storage", "No limit")
        } else {
            KitFact("Libraries", "${q.ownedLibraries} of ${q.maxLibraries ?: 0} created")
            state.me.uploads?.createUnavailableReason?.let { KitFact("New libraries", createReasonText(it)) }
            val max = q.maxStorageBytes ?: 0L
            KitFact("Storage", if (max > 0) "${formatBytes(q.usedBytes)} of ${formatBytes(max)} used" else "${formatBytes(q.usedBytes)} used")
            if (max > 0) SbProgressBar((q.usedBytes.toFloat() / max).coerceIn(0f, 1f), Modifier.padding(top = 4.dp))
            if (max > 0 && q.usedBytes > max) {
                Text("Over your limit by ${formatBytes(q.usedBytes - max)}. New uploads are blocked.", color = SbTheme.colors.dangerText, fontSize = 12.sp, modifier = Modifier.padding(top = 6.dp))
            }
        }
    }
}

private fun createReasonText(reason: String) = when (reason) {
    "limit_reached" -> "You've reached your library limit."
    "no_allowance" -> "You have no storage allowance yet."
    "read_only" -> "Storage is read-only."
    "not_configured" -> "Your own libraries aren't set up on this server."
    "disabled" -> "Uploads are turned off."
    else -> reason
}

@Composable
private fun SessionsSection(state: AccountUiState, actions: AccountActions) {
    KitSection("Active sessions") {
        val sessions = state.sessions
        when {
            sessions == null && state.sessionsError != null -> Text(state.sessionsError, color = SbTheme.colors.muted, fontSize = 13.sp)
            sessions == null -> SbLoading()
            else -> {
                sessions.forEach { SessionRow(it, state.offline, actions.onRevoke) }
                if (sessions.none { !it.current }) Text("No other sessions are signed in.", color = SbTheme.colors.muted, fontSize = 13.sp, modifier = Modifier.padding(top = 6.dp))
            }
        }
    }
}

/** What a session is called: the device name, else the browser, else a generic word. */
fun sessionName(s: SessionInfo): String =
    s.deviceName?.takeIf { it.isNotBlank() } ?: s.userAgent?.takeIf { it.isNotBlank() } ?: if (s.kind == "device") "Device" else "Web browser"

@Composable
private fun SessionRow(s: SessionInfo, offline: Boolean, onRevoke: (String) -> Unit) {
    val c = SbTheme.colors
    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp).testTag("session_${s.id}"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(Modifier.weight(1f)) {
            Text(sessionName(s), color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 2)
            Text(if (s.current) "This device" else "Last seen ${timeAgo(s.lastSeenAt)}", color = if (s.current) c.accentText else c.muted, fontSize = 12.sp)
        }
        if (!s.current) KitTextAction("Revoke", { onRevoke(s.id) }, Modifier.testTag(AccountTags.revoke(s.id)), danger = true, enabled = !offline)
    }
}

@Composable
private fun TotpSheets(state: AccountUiState, actions: AccountActions) {
    var password by remember(state.sheet) { mutableStateOf("") }
    var code by remember(state.sheet) { mutableStateOf("") }
    val context = LocalContext.current
    val close = { actions.onOpenSheet(null) }
    val error: @Composable () -> Unit = { state.error?.let { SbErrorBanner(it) } }
    when (val sheet = state.sheet) {
        null -> Unit
        TotpSheet.AskPasswordToEnable -> KitConfirmDialog(
            "Set up two-factor", "Enter your password to start.", "Continue", { actions.onBeginTotp(password) }, close,
            confirmEnabled = password.isNotEmpty() && !state.busy,
        ) {
            SbTextField("Password", password, { password = it }, password = true)
            if (state.canProveWithPasskey) PasskeyInsteadButton(state, actions.onBeginTotpWithPasskey)
            error()
        }
        is TotpSheet.Setup -> KitConfirmDialog(
            "Add an authenticator", "Scan the code with your authenticator app, or type the secret. Then enter the 6-digit code.", "Turn on",
            { actions.onConfirmTotp(code) }, close, confirmEnabled = code.trim().length >= 6 && !state.busy,
        ) {
            QrCode(sheet.otpauthUri, Modifier.align(Alignment.CenterHorizontally))
            Text(sheet.secret, color = SbTheme.colors.text, fontFamily = FontFamily.Monospace, fontSize = 13.sp)
            SbTextField("6-digit code", code, { code = it.filter(Char::isDigit).take(6) }, keyboardType = KeyboardType.NumberPassword, mono = true)
            error()
        }
        is TotpSheet.Codes -> KitConfirmDialog(
            sheet.title, "Each code works once if you lose your authenticator. Store them somewhere safe. They will not be shown again.", "Done", close, close,
            dismissLabel = "Close",
        ) {
            sheet.codes.chunked(2).forEach { pair ->
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    pair.forEach { Text(it, color = SbTheme.colors.text, fontFamily = FontFamily.Monospace, fontSize = 13.sp, modifier = Modifier.weight(1f)) }
                }
            }
            KitTextAction("Copy all codes", { copySensitive(context, "SoundBucket recovery codes", sheet.codes.joinToString("\n")) })
        }
        TotpSheet.Disable -> KitConfirmDialog(
            "Turn off two-factor?", "Your account will be protected by your password alone. Enter your password and a code from your authenticator.", "Turn off", { actions.onDisableTotp(password, code) }, close,
            destructive = true, confirmEnabled = password.isNotEmpty() && code.isNotBlank() && !state.busy,
        ) {
            SbTextField("Password", password, { password = it }, password = true)
            SbTextField("Code", code, { code = it.trim() }, mono = true)
            if (state.canProveWithPasskey) PasskeyInsteadButton(state, actions.onDisableTotpWithPasskey)
            error()
        }
        TotpSheet.AskPasswordForCodes -> KitConfirmDialog(
            "New recovery codes", "This replaces your old codes, which stop working. Enter your password and a code from your authenticator to continue.", "Generate", { actions.onRegenerate(password, code) }, close,
            confirmEnabled = password.isNotEmpty() && code.isNotBlank() && !state.busy,
        ) {
            SbTextField("Password", password, { password = it }, password = true)
            SbTextField("Code", code, { code = it.trim() }, mono = true)
            if (state.canProveWithPasskey) PasskeyInsteadButton(state, actions.onRegenerateWithPasskey)
            error()
        }
    }
}

/** In place of the password and code: a fresh passkey from this phone. */
@Composable
private fun PasskeyInsteadButton(state: AccountUiState, onClick: () -> Unit) {
    SbSecondaryButton("Use a passkey instead", onClick, Modifier.testTag(AccountTags.PasskeyInstead), enabled = !state.busy && !state.offline)
}
