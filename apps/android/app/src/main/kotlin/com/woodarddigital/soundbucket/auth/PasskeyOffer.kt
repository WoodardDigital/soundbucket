package com.woodarddigital.soundbucket.auth

import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.woodarddigital.soundbucket.core.data.PasskeyRepository
import com.woodarddigital.soundbucket.core.data.StepUpProof
import com.woodarddigital.soundbucket.core.designsystem.SbAuthScreen
import com.woodarddigital.soundbucket.core.designsystem.SbBodyText
import com.woodarddigital.soundbucket.core.designsystem.SbErrorBanner
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTitle
import com.woodarddigital.soundbucket.core.network.ErrorContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

object PasskeyOfferTags {
    const val Add = "passkey_offer_add"
    const val Skip = "passkey_offer_skip"
    const val Continue = "passkey_offer_continue"
}

/** What the one-time "Add a passkey" screen shows. */
data class PasskeyOfferUi(
    val busy: Boolean = false,
    /** The name the server gave the new passkey; set once it is added. */
    val addedName: String? = null,
    val error: String? = null,
)

/**
 * The one-time, skippable "Add a passkey" offer after an invite is accepted or the first account is created
 * (PASSKEYS-SPEC, Invites and first-run setup; the web's `PasskeyOffer.svelte`). The password just typed is the step-up
 * proof. It is held here only until the offer ends, and never put in a state object. Not offered before Android 14,
 * when the server has passkeys off, or when the new session is restricted to two-factor set-up.
 */
class PasskeyOfferFlow(
    private val passkeys: PasskeyRepository?,
    private val scope: CoroutineScope,
    /** Called once when the offer is over (added, skipped, or never shown). */
    private val finish: () -> Unit,
) {
    private val _ui = MutableStateFlow<PasskeyOfferUi?>(null)

    /** Null while there is no offer on screen. */
    val ui: StateFlow<PasskeyOfferUi?> = _ui
    private var password: String? = null

    /** Shows the offer when it applies, otherwise finishes at once. Never throws: a failed check just skips the offer. */
    fun begin(password: String, restricted: Boolean) {
        val repo = passkeys
        if (repo == null || restricted || !repo.supported) return finish()
        scope.launch {
            val available = try {
                repo.serverPasskeys()?.available == true
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                false
            }
            if (!available) return@launch finish()
            this@PasskeyOfferFlow.password = password
            _ui.value = PasskeyOfferUi()
        }
    }

    fun add() {
        val repo = passkeys ?: return
        val pw = password ?: return
        if (_ui.value?.busy != false) return
        scope.launch {
            _ui.update { it?.copy(busy = true, error = null) }
            try {
                val options = repo.registrationOptions(StepUpProof.Password(pw))
                val added = repo.finishRegistration(options)
                password = null
                _ui.update { it?.copy(addedName = added.name) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // Null for a cancelled sheet: the person's own choice, nothing to say.
                val text = repo.message(e, ErrorContext.Passkey)
                _ui.update { it?.copy(error = text) }
            } finally {
                _ui.update { it?.copy(busy = false) }
            }
        }
    }

    /** "Not now" and "Continue": the offer is over. */
    fun done() {
        password = null
        _ui.value = null
        finish()
    }
}

@Composable
fun PasskeyOfferScreen(ui: PasskeyOfferUi, onAdd: () -> Unit, onSkip: () -> Unit, onContinue: () -> Unit) {
    SbAuthScreen {
        if (ui.addedName != null) {
            SbTitle("Passkey added")
            SbBodyText(
                "\u201C${ui.addedName}\u201D is ready. You can rename or remove it in Account & security.",
                Modifier.padding(top = 8.dp),
            )
            SbPrimaryButton("Continue", onContinue, Modifier.padding(top = 24.dp).testTag(PasskeyOfferTags.Continue))
        } else {
            SbTitle("Sign in faster next time")
            SbBodyText(
                "Add a passkey to sign in with your fingerprint, face or screen lock. You can also do this later in Account & security.",
                Modifier.padding(top = 8.dp),
            )
            if (ui.error != null) SbErrorBanner(ui.error, Modifier.padding(top = 24.dp))
            SbPrimaryButton("Add a passkey", onAdd, Modifier.padding(top = 24.dp).testTag(PasskeyOfferTags.Add), loading = ui.busy)
            SbSecondaryButton("Not now", onSkip, Modifier.padding(top = 12.dp).testTag(PasskeyOfferTags.Skip), enabled = !ui.busy)
        }
    }
}
