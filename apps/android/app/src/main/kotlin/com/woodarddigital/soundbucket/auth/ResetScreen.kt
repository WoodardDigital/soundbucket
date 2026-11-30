package com.woodarddigital.soundbucket.auth

import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import com.woodarddigital.soundbucket.core.designsystem.SbAuthScreen
import com.woodarddigital.soundbucket.core.designsystem.SbBackButton
import com.woodarddigital.soundbucket.core.designsystem.SbBodyText
import com.woodarddigital.soundbucket.core.designsystem.SbErrorBanner
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTitle
import androidx.compose.ui.text.input.ImeAction

/** "Set your password": the page a reset link opens. Wording follows the web page. */
@Composable
fun ResetScreen(onBack: () -> Unit, onDone: () -> Unit, vm: ResetViewModel = hiltViewModel()) {
    val s by vm.state.collectAsState()
    LaunchedEffect(s.done) { if (s.done) { vm.consumeDone(); onDone() } }
    ResetContent(s, onBack, vm::onPassword, vm::onConfirm, vm::submit)
}

@Composable
fun ResetContent(
    s: ResetUiState,
    onBack: () -> Unit,
    onPassword: (String) -> Unit,
    onConfirm: (String) -> Unit,
    onSubmit: () -> Unit,
) {
    SbAuthScreen(topPadding = 8.dp) {
        SbBackButton(onBack)
        if (s.expired) {
            SbTitle("This link has expired", Modifier.padding(top = 16.dp))
            SbBodyText(
                "Password links stop working after a while, and each one can be used once. Ask an admin to send you a new link.",
                Modifier.padding(top = 8.dp),
            )
        } else {
            SbTitle("Set your password", Modifier.padding(top = 16.dp))
            ServerHostLine(s.server)
            SbBodyText("Choose a new password for your SoundBucket account.", Modifier.padding(top = 8.dp))
            if (s.error != null) SbErrorBanner(s.error, Modifier.padding(top = 24.dp))
            SbTextField(
                "New password", s.password, onPassword, Modifier.padding(top = 24.dp), password = true, enabled = !s.loading,
                supporting = "12 to 256 characters, and not your username.",
            )
            SbTextField(
                "Confirm password", s.confirm, onConfirm, Modifier.padding(top = 16.dp), password = true, enabled = !s.loading,
                imeAction = ImeAction.Go, onImeAction = onSubmit,
                supporting = if (s.mismatch) "Passwords do not match." else null,
            )
            SbPrimaryButton("Set password", onSubmit, Modifier.padding(top = 24.dp), enabled = s.canSubmit || s.loading, loading = s.loading)
        }
    }
}
