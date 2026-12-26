package com.woodarddigital.soundbucket.common

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.woodarddigital.soundbucket.core.data.StepUpFactor
import com.woodarddigital.soundbucket.core.data.StepUpPrompt
import com.woodarddigital.soundbucket.core.data.StepUpProof
import com.woodarddigital.soundbucket.core.designsystem.SbErrorBanner
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField

object StepUpTags {
    const val PwField = "step_up_pw"
    const val Code = "step_up_code"
    const val Passkey = "step_up_passkey"
}

/** The proof to send for what was typed: the code only when the prompt asked for one. */
fun stepUpProofOf(prompt: StepUpPrompt, password: String, code: String): StepUpProof =
    StepUpProof.Password(password, if (StepUpFactor.Totp in prompt.factors) code.trim() else null)

/** Confirm is enabled once every asked-for field is filled and no try is in flight. */
fun stepUpCanConfirm(prompt: StepUpPrompt, password: String, code: String): Boolean =
    password.isNotEmpty() && (StepUpFactor.Totp !in prompt.factors || code.isNotBlank()) && !prompt.busy

/**
 * Asks for exactly the factors the server named ([StepUpPrompt.factors]). [onAnswer] gets the proof, or null for Cancel
 * (also for a tap outside the dialog). The fields start empty for every ask, so a wrong password is never kept, and
 * they are plain state that goes away with the dialog. When the server accepts a passkey and this phone can use one,
 * "Use a passkey instead" calls [onUsePasskey]; the gate then fetches options and shows the phone's sheet.
 */
@Composable
fun StepUpDialog(prompt: StepUpPrompt, onAnswer: (StepUpProof?) -> Unit, onUsePasskey: () -> Unit = {}) {
    var password by remember(prompt.attempt) { mutableStateOf("") }
    var code by remember(prompt.attempt) { mutableStateOf("") }
    val needsTotp = StepUpFactor.Totp in prompt.factors
    KitConfirmDialog(
        "Confirm it's you",
        if (needsTotp) "Enter your password and a code from your authenticator to do this." else "Enter your password to do this.",
        "Confirm",
        { onAnswer(stepUpProofOf(prompt, password, code)) },
        { onAnswer(null) },
        confirmEnabled = stepUpCanConfirm(prompt, password, code),
    ) {
        StepUpFields(prompt, password, { password = it }, code, { code = it }, onUsePasskey)
    }
}

/** The fields of [StepUpDialog], on their own so they can be shown (and tested) without a window. */
@Composable
fun StepUpFields(
    prompt: StepUpPrompt,
    password: String,
    onPassword: (String) -> Unit,
    code: String,
    onCode: (String) -> Unit,
    onUsePasskey: () -> Unit = {},
) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (prompt.passkey) {
            SbSecondaryButton("Use a passkey instead", onUsePasskey, Modifier.testTag(StepUpTags.Passkey), enabled = !prompt.busy)
        }
        SbTextField("Your password", password, onPassword, Modifier.testTag(StepUpTags.PwField), password = true)
        if (StepUpFactor.Totp in prompt.factors) SbTextField("Authenticator code", code, { onCode(it.trim()) }, Modifier.testTag(StepUpTags.Code), mono = true)
        prompt.error?.let { SbErrorBanner(it) }
    }
}
