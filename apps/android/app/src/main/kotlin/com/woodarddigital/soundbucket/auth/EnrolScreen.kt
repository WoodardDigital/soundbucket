package com.woodarddigital.soundbucket.auth

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.PersistableBundle
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.net.toUri
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import com.woodarddigital.soundbucket.core.designsystem.SbAuthScreen
import com.woodarddigital.soundbucket.core.designsystem.SbBodyText
import com.woodarddigital.soundbucket.core.designsystem.SbCaption
import com.woodarddigital.soundbucket.core.designsystem.SbErrorBanner
import com.woodarddigital.soundbucket.core.designsystem.SbFonts
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbLink
import com.woodarddigital.soundbucket.core.designsystem.SbOtpField
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.SbTitle

private val STEP_LABELS = listOf("Password", "Authenticator", "Recovery codes")
private val STEP_TITLES = listOf("Confirm it's you", "Add an authenticator", "Save your recovery codes")

/** Puts text on the clipboard and, on Android 13+, asks the system to hide it from the paste preview. */
internal fun copySensitive(context: Context, label: String, text: String) {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    cm.setPrimaryClip(com.woodarddigital.soundbucket.common.sensitiveClip(label, text))
}

@Composable
fun EnrolScreen(onFinished: () -> Unit, onSignedOut: () -> Unit, vm: EnrolViewModel = hiltViewModel()) {
    val s by vm.state.collectAsState()
    LaunchedEffect(s.finished) { if (s.finished) onFinished() }
    val c = SbTheme.colors
    SbAuthScreen(topPadding = 24.dp) {
        Text(
            "STEP ${s.stepNumber} OF 3", color = c.muted, fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold, letterSpacing = 0.7.sp,
        )
        SbTitle(STEP_TITLES[s.stepNumber - 1], Modifier.padding(top = 6.dp))
        Row(Modifier.padding(top = 18.dp).semantics { contentDescription = "Enrolment progress" }, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            STEP_LABELS.forEachIndexed { i, label ->
                val reached = i < s.stepNumber
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Box(Modifier.fillMaxWidth().height(4.dp).background(if (reached) c.accent else c.border, RoundedCornerShape(2.dp)))
                    Text(label, color = if (i == s.stepNumber - 1) c.text else c.muted, fontSize = 12.sp,
                        fontWeight = if (i == s.stepNumber - 1) FontWeight.SemiBold else FontWeight.Normal)
                }
            }
        }
        if (s.error != null) SbErrorBanner(s.error!!, Modifier.padding(top = 20.dp))
        when (s.step) {
            EnrolStep.Password -> PasswordStep(s, vm)
            EnrolStep.Scan -> ScanStep(s, vm)
            EnrolStep.Codes -> CodesStep(s, vm)
        }
        if (s.step != EnrolStep.Codes) {
            Box(Modifier.fillMaxWidth().padding(top = 8.dp), contentAlignment = Alignment.Center) {
                SbLink("Sign out", { vm.signOut(onSignedOut) }, muted = true)
            }
        }
    }
}

@Composable
private fun PasswordStep(s: EnrolUiState, vm: EnrolViewModel) {
    val c = SbTheme.colors
    Row(
        Modifier
            .padding(top = 24.dp)
            .fillMaxWidth()
            .background(c.surface, RoundedCornerShape(12.dp))
            .border(1.dp, c.accent, RoundedCornerShape(12.dp))
            .padding(14.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SbIconView(SbIcon.Shield, c.accentText)
        Text("Your server requires two-factor sign-in for your account", color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, lineHeight = 21.sp)
    }
    SbCaption("You will add an authenticator app, then save recovery codes. First, confirm it is you.", Modifier.padding(top = 14.dp))
    SbTextField(
        "Current password", s.password, vm::onPassword, Modifier.padding(top = 20.dp),
        password = true, enabled = !s.loading, imeAction = ImeAction.Go, onImeAction = vm::begin,
    )
    SbPrimaryButton("Continue", vm::begin, Modifier.padding(top = 24.dp), enabled = s.password.isNotEmpty() || s.loading, loading = s.loading)
}

@Composable
private fun ScanStep(s: EnrolUiState, vm: EnrolViewModel) {
    val c = SbTheme.colors
    val context = LocalContext.current
    var noApp by remember { mutableStateOf(false) }
    val focus = remember { FocusRequester() }
    SbCaption("Scan this code with your authenticator app, or type the key in by hand.", Modifier.padding(top = 20.dp))
    Box(Modifier.fillMaxWidth().padding(top = 16.dp), contentAlignment = Alignment.Center) { QrCode(s.otpauthUri) }
    Column(Modifier.padding(top = 20.dp)) {
        Text("Manual key", color = c.text2, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(bottom = 6.dp))
        Row(
            Modifier
                .fillMaxWidth()
                .background(c.surface, RoundedCornerShape(10.dp))
                .border(1.dp, c.border, RoundedCornerShape(10.dp))
                .padding(start = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                s.secret.chunked(4).joinToString(" "), color = c.text, fontSize = 14.sp, fontFamily = SbFonts.mono,
                modifier = Modifier.weight(1f).padding(vertical = 12.dp),
            )
            Row(
                Modifier
                    .height(52.dp)
                    .clickable(role = Role.Button) { copySensitive(context, "Authenticator key", s.secret) }
                    .padding(horizontal = 12.dp)
                    .semantics { contentDescription = "Copy manual key" },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                SbIconView(SbIcon.Copy, c.accentText, size = 18.dp)
                Text("Copy", color = c.accentText, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            }
        }
    }
    SbSecondaryButton("Open in authenticator app", {
        try {
            context.startActivity(Intent(Intent.ACTION_VIEW, s.otpauthUri.toUri()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: ActivityNotFoundException) {
            noApp = true
        }
    }, Modifier.padding(top = 16.dp))
    if (noApp) SbCaption("No authenticator app found. Install one, or scan the code from another device.", Modifier.padding(top = 8.dp))
    Column(Modifier.padding(top = 16.dp)) {
        Text("6-digit code", color = c.text2, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(bottom = 6.dp))
        SbOtpField(s.code, vm::onCode, onComplete = vm::confirm, focusRequester = focus)
    }
    SbPrimaryButton("Verify and continue", vm::confirm, Modifier.padding(top = 24.dp), enabled = s.code.length == 6 || s.loading, loading = s.loading)
}

@Composable
private fun CodesStep(s: EnrolUiState, vm: EnrolViewModel) {
    val c = SbTheme.colors
    val context = LocalContext.current
    SbBodyText(
        "Each code works once if you lose your authenticator. Store them somewhere safe. They will not be shown again.",
        Modifier.padding(top = 20.dp), muted = true,
    )
    Column(
        Modifier
            .padding(top = 14.dp)
            .fillMaxWidth()
            .background(c.surface, RoundedCornerShape(10.dp))
            .border(1.dp, c.border, RoundedCornerShape(10.dp))
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        s.recoveryCodes.chunked(2).forEach { pair ->
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                pair.forEach { code ->
                    Text(code, color = c.text, fontSize = 14.sp, fontFamily = SbFonts.mono, modifier = Modifier.weight(1f))
                }
            }
        }
    }
    SbSecondaryButton("Copy all codes", { copySensitive(context, "SoundBucket recovery codes", s.recoveryCodes.joinToString("\n")) }, Modifier.padding(top = 16.dp))
    Row(
        Modifier
            .padding(top = 12.dp)
            .fillMaxWidth()
            .clickable(role = Role.Checkbox) { vm.onSaved(!s.saved) },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Checkbox(
            checked = s.saved, onCheckedChange = vm::onSaved,
            colors = CheckboxDefaults.colors(checkedColor = c.accent, checkmarkColor = c.onAccent, uncheckedColor = c.borderStrong),
            modifier = Modifier.size(48.dp),
        )
        Text("I have saved my recovery codes", color = c.text, fontSize = 14.sp)
    }
    SbPrimaryButton("Finish", vm::finish, Modifier.padding(top = 12.dp), enabled = s.saved)
}
