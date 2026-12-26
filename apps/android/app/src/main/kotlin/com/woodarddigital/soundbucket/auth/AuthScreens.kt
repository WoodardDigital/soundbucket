package com.woodarddigital.soundbucket.auth

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.collectAsState
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import com.woodarddigital.soundbucket.core.designsystem.SbAuthScreen
import com.woodarddigital.soundbucket.core.designsystem.SbBackButton
import com.woodarddigital.soundbucket.core.designsystem.SbBodyText
import com.woodarddigital.soundbucket.core.designsystem.SbCaption
import com.woodarddigital.soundbucket.core.designsystem.SbErrorBanner
import com.woodarddigital.soundbucket.core.designsystem.SbLink
import com.woodarddigital.soundbucket.core.designsystem.SbOtpField
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTitle
import com.woodarddigital.soundbucket.core.designsystem.SbWordmark

@Composable
fun ServerScreen(onNext: (AfterServer) -> Unit, vm: ServerViewModel = hiltViewModel()) {
    val s by vm.state.collectAsState()
    LaunchedEffect(s.next) { s.next?.let { vm.consumeNext(); onNext(it) } }
    SbAuthScreen {
        SbWordmark()
        SbBodyText("Connect to your server", Modifier.padding(top = 10.dp), muted = true)
        if (s.error != null) SbErrorBanner(s.error!!, Modifier.padding(top = 28.dp))
        SbTextField(
            label = "Server address",
            value = s.url,
            onValueChange = vm::onUrl,
            modifier = Modifier.padding(top = if (s.error != null) 16.dp else 28.dp),
            placeholder = "https://soundbucket.example.com",
            keyboardType = KeyboardType.Uri,
            imeAction = ImeAction.Go,
            onImeAction = vm::check,
            enabled = !s.loading,
            supporting = "The address you use in a browser. We check it before going on.",
        )
        SbPrimaryButton("Continue", vm::check, Modifier.padding(top = 24.dp), enabled = s.url.isNotBlank(), loading = s.loading)
    }
}

object LoginTags {
    const val Passkey = "login_passkey"
}

@Composable
fun LoginScreen(
    signedOut: Boolean,
    onNav: (AuthNav) -> Unit,
    onInvite: () -> Unit,
    onChangeServer: () -> Unit,
    vm: LoginViewModel = hiltViewModel(),
    passwordReset: Boolean = false,
) {
    val s by vm.state.collectAsState()
    LaunchedEffect(s.nav) { s.nav?.let { vm.consumeNav(); onNav(it) } }
    val password = remember { FocusRequester() }
    SbAuthScreen {
        SbWordmark()
        SbBodyText("Sign in to your server", Modifier.padding(top = 10.dp), muted = true)
        if (s.server.isNotEmpty()) {
            SbBodyText(s.server, Modifier.padding(top = 2.dp).testTag("login_server"), muted = false)
        }
        if (s.cleartext) {
            SbErrorBanner(
                "This server uses http, not https. Your password and session are sent unencrypted. Use it only for local development.",
                Modifier.padding(top = 16.dp).testTag("login_cleartext_warning"),
            )
        }
        val banner = s.error ?: if (signedOut) "You've been signed out. Sign in again." else null
        if (banner != null) SbErrorBanner(banner, Modifier.padding(top = 28.dp))
        else if (passwordReset) SbBodyText("Your password was saved. Sign in with it.", Modifier.padding(top = 28.dp).testTag("login_password_reset"), muted = false)
        SbTextField(
            "Username", s.username, vm::onUsername,
            Modifier.padding(top = if (banner != null || passwordReset) 16.dp else 28.dp),
            enabled = !s.loading,
            onImeAction = { password.requestFocus() },
        )
        SbTextField(
            "Password", s.password, vm::onPassword, Modifier.padding(top = 16.dp),
            password = true, enabled = !s.loading,
            imeAction = ImeAction.Go, onImeAction = vm::submit, focusRequester = password,
        )
        SbPrimaryButton("Sign in", vm::submit, Modifier.padding(top = 24.dp), enabled = s.canSubmit || s.loading, loading = s.loading)
        if (s.passkeyAvailable) {
            SbCaption("or", Modifier.padding(top = 12.dp).fillMaxWidth(), center = true)
            SbSecondaryButton(
                "Sign in with a passkey", vm::signInWithPasskey, Modifier.padding(top = 12.dp).testTag(LoginTags.Passkey),
                enabled = s.canUsePasskey || s.passkeyBusy, loading = s.passkeyBusy,
            )
        }
        SbCaption("Forgot your password? Ask an admin to reset your password.", Modifier.padding(top = 14.dp).fillMaxWidth(), center = true)
        Spacer(Modifier.height(24.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
            SbBodyText("Have an invite?", muted = true)
            SbLink("Accept it here", onInvite)
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) { SbLink("Change server", onChangeServer, muted = true) }
    }
}

@Composable
fun MfaScreen(onBack: () -> Unit, onDone: (AuthNav.Done) -> Unit, vm: MfaViewModel = hiltViewModel()) {
    val s by vm.state.collectAsState()
    LaunchedEffect(s.done) { s.done?.let { vm.consumeDone(); onDone(it) } }
    val focus = remember { FocusRequester() }
    LaunchedEffect(s.useRecovery) { runCatching { focus.requestFocus() } }
    SbAuthScreen(topPadding = 8.dp) {
        SbBackButton(onBack, Modifier.padding(start = 0.dp))
        SbTitle("Two-factor sign-in", Modifier.padding(top = 16.dp))
        SbBodyText(
            if (s.useRecovery) "Enter one of your recovery codes." else "Enter the 6-digit code from your authenticator app.",
            Modifier.padding(top = 8.dp),
        )
        if (s.error != null) SbErrorBanner(s.error!!, Modifier.padding(top = 24.dp))
        Column(Modifier.padding(top = 24.dp)) {
            if (s.useRecovery) {
                SbTextField(
                    "Recovery code", s.recoveryCode, vm::onRecovery, placeholder = "xxxx-xxxx-xxxx", mono = true,
                    imeAction = ImeAction.Go, onImeAction = vm::submit, focusRequester = focus,
                    supporting = "Each recovery code works once.",
                )
            } else {
                SbBodyText("6-digit code", muted = true, modifier = Modifier.padding(bottom = 6.dp))
                SbOtpField(s.code, vm::onCode, onComplete = vm::submit, focusRequester = focus)
                SbCaption("From your authenticator app. It changes every 30 seconds.", Modifier.padding(top = 8.dp))
            }
        }
        if (s.expired) {
            SbPrimaryButton("Back to sign in", onBack, Modifier.padding(top = 24.dp))
        } else {
            SbPrimaryButton("Verify", vm::submit, Modifier.padding(top = 24.dp), enabled = s.canSubmit || s.loading, loading = s.loading)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
                SbLink(if (s.useRecovery) "Use an authenticator code instead" else "Use a recovery code instead", vm::toggleRecovery)
            }
        }
    }
}

@Composable
fun SetupScreen(onBack: () -> Unit, onDone: (AuthNav.Done) -> Unit, vm: SetupViewModel = hiltViewModel()) {
    val s by vm.state.collectAsState()
    LaunchedEffect(s.done) { s.done?.let { vm.consumeDone(); onDone(it) } }
    val offer by vm.offer.collectAsState()
    offer?.let { PasskeyOfferScreen(it, vm::addPasskey, vm::offerDone, vm::offerDone); return }
    SbAuthScreen(topPadding = 8.dp) {
        SbBackButton(onBack)
        SbTitle("Set up your server", Modifier.padding(top = 16.dp))
        SbBodyText(
            "This server has no accounts yet. Create the first administrator. " +
                "The setup token is in the server log, or from `soundbucket setup-token`.",
            Modifier.padding(top = 8.dp),
        )
        if (s.error != null) SbErrorBanner(s.error!!, Modifier.padding(top = 24.dp))
        SbTextField("Setup token", s.token, vm::onToken, Modifier.padding(top = 24.dp), mono = true, enabled = !s.loading)
        SbTextField("Username", s.username, vm::onUsername, Modifier.padding(top = 16.dp), enabled = !s.loading)
        SbTextField("Display name (optional)", s.displayName, vm::onDisplayName, Modifier.padding(top = 16.dp), enabled = !s.loading)
        SbTextField(
            "Password", s.password, vm::onPassword, Modifier.padding(top = 16.dp), password = true, enabled = !s.loading,
            imeAction = ImeAction.Go, onImeAction = vm::submit, supporting = "12 to 256 characters.",
        )
        SbPrimaryButton("Create administrator", vm::submit, Modifier.padding(top = 24.dp), enabled = s.canSubmit || s.loading, loading = s.loading)
    }
}

@Composable
fun InviteScreen(onBack: () -> Unit, onDone: (AuthNav.Done) -> Unit, vm: InviteViewModel = hiltViewModel()) {
    val s by vm.state.collectAsState()
    LaunchedEffect(s.done) { s.done?.let { vm.consumeDone(); onDone(it) } }
    val offer by vm.offer.collectAsState()
    offer?.let { PasskeyOfferScreen(it, vm::addPasskey, vm::offerDone, vm::offerDone); return }
    SbAuthScreen(topPadding = 8.dp) {
        SbBackButton(onBack)
        SbTitle("Accept your invite", Modifier.padding(top = 16.dp))
        ServerHostLine(s.server)
        if (s.validCode == null) {
            SbBodyText("Paste the invite code or link you were sent.", Modifier.padding(top = 8.dp))
            if (s.error != null) SbErrorBanner(s.error!!, Modifier.padding(top = 24.dp))
            SbTextField(
                "Invite code or link", s.codeInput, vm::onCodeInput, Modifier.padding(top = 24.dp), mono = true,
                imeAction = ImeAction.Go, onImeAction = vm::checkCode, enabled = !s.loading,
            )
            SbPrimaryButton("Continue", vm::checkCode, Modifier.padding(top = 24.dp), enabled = s.canCheck || s.loading, loading = s.loading)
        } else {
            SbBodyText("Choose a username and password for your account.", Modifier.padding(top = 8.dp))
            if (s.error != null) SbErrorBanner(s.error!!, Modifier.padding(top = 24.dp))
            SbTextField("Username", s.username, vm::onUsername, Modifier.padding(top = 24.dp), enabled = !s.loading)
            SbTextField("Display name (optional)", s.displayName, vm::onDisplayName, Modifier.padding(top = 16.dp), enabled = !s.loading)
            SbTextField(
                "Password", s.password, vm::onPassword, Modifier.padding(top = 16.dp), password = true, enabled = !s.loading,
                imeAction = ImeAction.Go, onImeAction = vm::accept, supporting = "12 to 256 characters.",
            )
            SbPrimaryButton("Create account", vm::accept, Modifier.padding(top = 24.dp), enabled = s.canAccept || s.loading, loading = s.loading)
        }
    }
}

/** "Server: <host>", shown big enough to read on the screens a link opens, so the person sees where the account will be made. */
@Composable
fun ServerHostLine(host: String, modifier: Modifier = Modifier) {
    if (host.isEmpty()) return
    val c = SbTheme.colors
    Column(modifier.padding(top = 12.dp).testTag("link_server_host")) {
        Text("SERVER", color = c.muted, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.7.sp)
        Text(host, color = c.text, fontSize = 18.sp, fontWeight = FontWeight.Bold)
    }
}
