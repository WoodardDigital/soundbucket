package com.woodarddigital.soundbucket.account

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.admin.passkeyDetail
import com.woodarddigital.soundbucket.common.KitConfirmDialog
import com.woodarddigital.soundbucket.common.KitPill
import com.woodarddigital.soundbucket.common.KitSection
import com.woodarddigital.soundbucket.common.KitTextAction
import com.woodarddigital.soundbucket.core.designsystem.SbErrorBanner
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.PasskeyView

/** Why passkeys are off, for admins (the server sends `reason` to admins only). */
fun passkeyReasonText(reason: String?): String? = when (reason) {
    "public_url_not_https" -> "They need an https address (SB_PUBLIC_URL)."
    "public_url_is_ip" -> "They need a domain name, not an IP address."
    "off" -> "Turned off with SB_PASSKEYS."
    "no_public_url" -> "The server has no public address (SB_PUBLIC_URL)."
    else -> null
}

/** "Synced" for a passkey a provider backs up, "This device only" for one that lives on one device or key. */
fun passkeyPill(p: PasskeyView): String? = when {
    p.synced -> "Synced"
    p.deviceType == "single_device" -> "This device only"
    else -> null
}

/**
 * Account's "Passkeys" section (shown on Android 14+ with a server that knows passkeys): the list with rename and
 * remove, "Add a passkey" (step-up, then the phone's sheet), the limit of 10, and why they are off when they are.
 */
@Composable
internal fun PasskeysSection(state: AccountUiState, actions: AccountActions) {
    val c = SbTheme.colors
    var renaming by remember { mutableStateOf<PasskeyView?>(null) }
    var removing by remember { mutableStateOf<PasskeyView?>(null) }
    var freshId by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(state.addedPasskey) {
        state.addedPasskey?.let {
            renaming = it
            freshId = it.id
            actions.onAddedPasskeyShown()
        }
    }
    val server = state.passkeyServer
    KitSection("Passkeys") {
        Text(
            "Sign in with your fingerprint, face, screen lock, password manager or a security key. Your password keeps working.",
            color = c.text2, fontSize = 13.sp,
        )
        val list = state.passkeys
        when {
            list == null && state.passkeyError == null -> SbLoading()
            list.isNullOrEmpty() -> if (list != null) Text("No passkeys yet.", color = c.muted, fontSize = 13.sp, modifier = Modifier.padding(top = 6.dp))
            else -> list.forEach { p -> PasskeyRow(p, state, onRename = { renaming = p }, onRemove = { removing = p }) }
        }
        state.passkeyError?.let { SbErrorBanner(it, Modifier.padding(top = 6.dp)) }
        if (server?.available != true) {
            Text("Passkeys aren't available on this server.", color = c.muted, fontSize = 13.sp, modifier = Modifier.padding(top = 6.dp).testTag("account_passkeys_off"))
            passkeyReasonText(server?.reason)?.let { Text(it, color = c.muted, fontSize = 12.sp) }
        } else if (state.passkeyLimitReached) {
            Text("You have ${state.passkeyMax} passkeys, the most allowed.", color = c.muted, fontSize = 13.sp, modifier = Modifier.padding(top = 6.dp))
        } else {
            SbPrimaryButton(
                "Add a passkey", actions.onAddPasskey, Modifier.padding(top = 8.dp).testTag(AccountTags.AddPasskey),
                enabled = !state.offline && !state.busy && state.passkeys != null, loading = state.busy && state.stepUp == null,
            )
        }
    }
    renaming?.let { p ->
        RenamePasskeyDialog(p, fresh = p.id == freshId, busy = state.busy) { name ->
            if (name != null && name.trim() != p.name) actions.onRenamePasskey(p.id, name.trim())
            renaming = null
            freshId = null
        }
    }
    removing?.let { p ->
        KitConfirmDialog(
            "Remove “${p.name}”?", "You won't be able to sign in with it any more. Also delete it from your device or password manager.", "Remove",
            { actions.onRemovePasskey(p.id); removing = null }, { removing = null }, destructive = true,
        )
    }
}

@Composable
private fun PasskeyRow(p: PasskeyView, state: AccountUiState, onRename: () -> Unit, onRemove: () -> Unit) {
    val c = SbTheme.colors
    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp).testTag("passkey_${p.id}"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(p.name, color = if (p.usable) c.text else c.muted, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, modifier = Modifier.weight(1f, fill = false))
                if (p.usable) passkeyPill(p)?.let { KitPill(it) }
            }
            Text(passkeyDetail(p), color = c.muted, fontSize = 12.sp)
        }
        val enabled = !state.offline && !state.busy
        if (p.usable) KitTextAction("Rename", onRename, Modifier.testTag(AccountTags.renamePasskey(p.id)), enabled = enabled)
        KitTextAction("Remove", onRemove, Modifier.testTag(AccountTags.removePasskey(p.id)), danger = true, enabled = enabled)
    }
}

/** Renaming, also opened once right after adding ("Passkey added." with the suggested name ready to change). */
@Composable
private fun RenamePasskeyDialog(p: PasskeyView, fresh: Boolean, busy: Boolean, onDone: (String?) -> Unit) {
    var name by remember(p.id) { mutableStateOf(p.name) }
    KitConfirmDialog(
        if (fresh) "Passkey added" else "Rename passkey",
        if (fresh) "Give it a name you'll recognise, such as the phone or password manager it's saved in." else "A name you'll recognise.",
        "Save", { onDone(name) }, { onDone(null) }, dismissLabel = if (fresh) "Keep this name" else "Cancel",
        confirmEnabled = name.trim().length in 1..64 && !busy,
    ) {
        SbTextField("Name", name, { name = it.take(64) })
    }
}
