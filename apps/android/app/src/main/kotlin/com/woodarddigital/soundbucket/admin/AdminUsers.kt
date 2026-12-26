package com.woodarddigital.soundbucket.admin

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.common.KitChoiceRow
import com.woodarddigital.soundbucket.common.KitConfirmDialog
import com.woodarddigital.soundbucket.common.KitFact
import com.woodarddigital.soundbucket.common.KitPill
import com.woodarddigital.soundbucket.common.KitSection
import com.woodarddigital.soundbucket.common.KitSwitchRow
import com.woodarddigital.soundbucket.common.KitTextAction
import com.woodarddigital.soundbucket.core.designsystem.SbChip
import com.woodarddigital.soundbucket.core.designsystem.SbErrorBanner
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatBytes
import com.woodarddigital.soundbucket.core.designsystem.initialOf
import com.woodarddigital.soundbucket.core.model.AdminUser

@Composable
internal fun UsersTab(state: AdminUiState, vm: AdminCommands) {
    val c = SbTheme.colors
    var creating by remember { mutableStateOf(false) }
    val users = state.overview?.users.orEmpty().sortedForAdmin()
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 32.dp)) {
        users.forEach { u ->
            Row(
                Modifier.fillMaxWidth().clickable(role = Role.Button) { vm.selectUser(u.id) }.testTag(AdminTags.user(u.id)).padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(Modifier.size(40.dp).background(c.chip, CircleShape), contentAlignment = Alignment.Center) {
                    Text(initialOf(u.shownName), color = c.text, fontWeight = FontWeight.Bold)
                }
                Column(Modifier.weight(1f)) {
                    Text(u.shownName, color = c.text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                    if (!u.adminLabel.isNullOrBlank()) Text("@${u.username}", color = c.muted, fontSize = 12.sp)
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(top = 4.dp)) {
                        KitPill(if (u.isAdmin) "Admin" else "Member", accent = u.isAdmin)
                        KitPill(if (u.totpEnabled) "2FA on" else "2FA off")
                        if (u.disabled) KitPill("Disabled", danger = true)
                    }
                }
            }
        }
        KitTextAction("Add user", { creating = true }, Modifier.padding(horizontal = 16.dp))
    }
    if (creating) CreateUserDialog(state, vm) { creating = false }
}

@Composable
private fun CreateUserDialog(state: AdminUiState, vm: AdminCommands, onClose: () -> Unit) {
    var username by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var display by remember { mutableStateOf("") }
    var admin by remember { mutableStateOf(false) }
    KitConfirmDialog(
        "Add a user", "Creates an account with this password. People can also join by invite link.", "Create",
        { vm.createUser(username, password, display.ifBlank { null }, admin, onClose) }, onClose,
        confirmEnabled = username.isNotBlank() && password.length >= 12 && !state.busy,
    ) {
        SbTextField("Username", username, { username = it })
        SbTextField("Display name (optional)", display, { display = it })
        SbTextField("Password", password, { password = it }, password = true, supporting = "At least 12 characters.")
        KitSwitchRow("Admin", "Admins can open this area and have no limits.", admin, { admin = it })
        state.dialogError?.let { SbErrorBanner(it) }
    }
}

@Composable
internal fun UserDetail(state: AdminUiState, user: AdminUser, vm: AdminCommands) {
    val c = SbTheme.colors
    var confirm by remember { mutableStateOf<(@Composable () -> Unit)?>(null) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(Modifier.padding(horizontal = 16.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            KitPill(if (user.isAdmin) "Admin" else "Member", accent = user.isAdmin)
            KitPill(if (user.totpEnabled) "2FA on" else "2FA off")
            if (user.disabled) KitPill("Disabled", danger = true)
            Text("@${user.username} · Joined ${java.text.DateFormat.getDateInstance().format(java.util.Date(user.createdAt))}", color = c.muted, fontSize = 12.sp)
        }
        state.dialogError?.let { Box(Modifier.padding(horizontal = 16.dp)) { SbErrorBanner(it) } }
        NameSection(user, vm)
        if (user.isAdmin) {
            KitSection("Uploads and storage") { Text("Admins have no limits.", color = c.muted, fontSize = 13.sp) }
        } else {
            LimitsSection(state, user, vm)
        }
        if (state.requestsEnabled) RequestsSection(user, vm)
        if (!user.isAdmin) AccessSection(state, user, vm)
        KitSection("Account actions") {
            // The server refuses these two on the caller's own account; they change their own in Account.
            val own = user.id == state.selfId
            if (!own) KitTextAction("Reset password", { vm.resetPassword(user.id) }, Modifier.testTag(AdminTags.ResetPassword))
            KitTextAction("Revoke all sessions", { confirm = { AdminConfirm("Revoke sessions?", "Every device ${user.shownName} is signed in on will be signed out.", "Revoke", { vm.revokeSessions(user.id) }, { confirm = null }) } })
            if (user.totpEnabled && !own) {
                KitTextAction("Reset two-factor", { confirm = { AdminConfirm("Reset two-factor?", "Turns two-factor off, deletes their recovery codes and ends all their sessions.", "Reset", { vm.resetTotp(user.id) }, { confirm = null }) } }, Modifier.testTag(AdminTags.ResetTotp))
            }
            if (user.disabled) {
                KitTextAction("Enable account", { vm.updateUser(user.id, mapOf("disabled" to false), "Account enabled.") })
            } else {
                KitTextAction("Disable account", { confirm = { AdminConfirm("Disable ${user.shownName}?", "They are signed out everywhere and can't sign in until you enable the account again.", "Disable", { vm.updateUser(user.id, mapOf("disabled" to true), "Account disabled.") }, { confirm = null }) } }, danger = true)
            }
            // Servers older than passkeys send no count: nothing to show.
            if (user.passkeyCount != null) PasskeysRows(state, user, vm) { confirm = it }
        }
    }
    confirm?.invoke()
}

/** "Passkeys: n", the list on demand with Remove on each row, and "Remove all passkeys" behind a confirmation. */
@Composable
private fun PasskeysRows(state: AdminUiState, user: AdminUser, vm: AdminCommands, setConfirm: ((@Composable () -> Unit)?) -> Unit) {
    val c = SbTheme.colors
    val n = user.passkeyCount ?: 0
    val open = state.passkeys?.takeIf { it.userId == user.id }
    Row(Modifier.fillMaxWidth().padding(top = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("Passkeys: $n", color = c.text, fontSize = 14.sp, modifier = Modifier.weight(1f).testTag(AdminTags.PasskeyCount))
        if (n > 0) {
            KitTextAction(if (open == null) "Show passkeys" else "Hide passkeys", { vm.showPasskeys(if (open == null) user.id else null) }, Modifier.testTag(AdminTags.ShowPasskeys))
        }
    }
    if (open != null) {
        when {
            open.error != null -> Text(open.error, color = c.muted, fontSize = 13.sp)
            open.passkeys == null -> Text("Loading…", color = c.muted, fontSize = 13.sp)
            else -> open.passkeys.forEach { p ->
                Row(Modifier.fillMaxWidth().padding(vertical = 4.dp).testTag("admin_passkey_${p.id}"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Column(Modifier.weight(1f)) {
                        Text(p.name, color = if (p.usable) c.text else c.muted, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 2)
                        Text(passkeyDetail(p), color = c.muted, fontSize = 12.sp)
                    }
                    KitTextAction("Remove", { vm.removePasskey(user.id, p.id) }, Modifier.testTag(AdminTags.removePasskey(p.id)), danger = true, enabled = !state.busy)
                }
            }
        }
    }
    if (n > 0) {
        KitTextAction(
            "Remove all passkeys",
            {
                setConfirm {
                    AdminConfirm(
                        "Remove all passkeys?", "Remove all of ${user.shownName}'s passkeys? They can still sign in with their password.", "Remove all",
                        { vm.removeAllPasskeys(user.id) }, { setConfirm(null) },
                    )
                }
            },
            Modifier.testTag(AdminTags.RemoveAllPasskeys), danger = true, enabled = !state.busy,
        )
    }
}

/** "Added 12 Dec 2026 · Last used 3 days ago", plus where an unusable passkey was made. */
internal fun passkeyDetail(p: com.woodarddigital.soundbucket.core.model.PasskeyView): String {
    val added = "Added ${java.text.DateFormat.getDateInstance().format(java.util.Date(p.createdAt))}"
    val used = p.lastUsedAt?.let { "Last used ${com.woodarddigital.soundbucket.core.designsystem.timeAgo(it)}" } ?: "Never used"
    return if (p.usable) "$added · $used" else "Made for ${p.rpId}. It doesn't work at this address."
}

@Composable
private fun NameSection(user: AdminUser, vm: AdminCommands) {
    var label by remember(user.id, user.adminLabel) { mutableStateOf(user.adminLabel.orEmpty()) }
    KitSection("Name") {
        SbTextField("Private name (only admins see it)", label, { label = it.take(64) })
        Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            KitTextAction("Save", { vm.updateUser(user.id, mapOf("adminLabel" to label.trim().ifEmpty { null })) }, enabled = label.trim() != user.adminLabel.orEmpty())
            if (!user.adminLabel.isNullOrBlank()) KitTextAction("Clear", { vm.updateUser(user.id, mapOf("adminLabel" to null)) })
        }
    }
}

@Composable
private fun LimitsSection(state: AdminUiState, user: AdminUser, vm: AdminCommands) {
    val initial = toField(user.maxStorageBytes ?: 0)
    var libs by remember(user.id, user.maxLibraries) { mutableStateOf((user.maxLibraries ?: 0).toString()) }
    var size by remember(user.id, user.maxStorageBytes) { mutableStateOf(initial.first) }
    var unit by remember(user.id, user.maxStorageBytes) { mutableStateOf(initial.second) }
    var drive by remember(user.id, user.canUseDrive) { mutableStateOf(user.canUseDrive == true) }
    var driveCap by remember(user.id, user.maxDriveLibraries) { mutableStateOf(user.maxDriveLibraries?.toString().orEmpty()) }
    val libsValue = libs.trim().toIntOrNull()?.takeIf { it in 0..1000 }
    val bytes = parseSize(size, unit)
    val cap = parseOptionalInt(driveCap, 0..50)
    val valid = libsValue != null && bytes != null && cap != OptionalInt.Invalid
    KitSection("Uploads and storage") {
        SbTextField("Libraries they can create (0 to 1000)", libs, { libs = it }, keyboardType = KeyboardType.Number)
        Row(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Bottom) {
            SbTextField("Storage allowance", size, { size = it }, Modifier.weight(1f), keyboardType = KeyboardType.Decimal)
            SizeUnit.entries.forEach { u -> SbChip(u.name, unit == u, { unit = u }) }
        }
        Text("0 means none. Uploading needs both an upload grant and storage allowance.", color = SbTheme.colors.muted, fontSize = 12.sp, modifier = Modifier.padding(top = 4.dp))
        KitFact("Using", "${formatBytes(user.usedBytes ?: 0)} across ${user.ownedLibraries ?: 0} libraries")
        if (state.driveEnabled) {
            KitSwitchRow("Can connect Google Drive", null, drive, { drive = it })
            if (drive) SbTextField("Google Drive libraries (blank for the server default)", driveCap, { driveCap = it }, keyboardType = KeyboardType.Number)
            KitFact("Drive libraries", "${user.driveLibraries ?: 0} of ${user.maxDriveLibraries?.toString() ?: "the server default"}")
        }
        SbPrimaryButton(
            "Save", {
                val fields = mutableMapOf<String, Any?>("maxLibraries" to libsValue, "maxStorageBytes" to bytes)
                if (state.driveEnabled) {
                    if (drive != (user.canUseDrive == true)) fields["canUseDrive"] = drive
                    val newCap = (cap as? OptionalInt.Value)?.n
                    if (drive && newCap != user.maxDriveLibraries) fields["maxDriveLibraries"] = newCap
                }
                vm.updateUser(user.id, fields)
            },
            Modifier.padding(top = 10.dp), enabled = valid && !state.busy, loading = state.busy,
        )
    }
}

@Composable
private fun RequestsSection(user: AdminUser, vm: AdminCommands) {
    var perDay by remember(user.id, user.musicRequestsPerDay) { mutableStateOf(user.musicRequestsPerDay?.toString().orEmpty()) }
    KitSection("Album requests") {
        if (user.isAdmin) {
            Text("Admins can always request albums, and they are fetched at once.", color = SbTheme.colors.muted, fontSize = 13.sp)
            return@KitSection
        }
        KitChoiceRow(
            "Requests", listOf("off" to "Off", "approval" to "Needs approval", "auto" to "Automatic"), user.musicRequests ?: "off",
            { v -> v?.let { vm.updateUser(user.id, mapOf("musicRequests" to it)) } },
            note = "They also need access to the music library that Lidarr fills.",
        )
        SbTextField("Requests per day (blank for the server default)", perDay, { perDay = it }, keyboardType = KeyboardType.Number)
        val parsed = parseOptionalInt(perDay, 0..10_000)
        KitTextAction(
            "Save requests per day",
            { vm.updateUser(user.id, mapOf("musicRequestsPerDay" to (parsed as? OptionalInt.Value)?.n)) },
            enabled = parsed != OptionalInt.Invalid && (parsed as? OptionalInt.Value)?.n != user.musicRequestsPerDay,
        )
    }
}

@Composable
private fun AccessSection(state: AdminUiState, user: AdminUser, vm: AdminCommands) {
    val overview = state.overview ?: return
    KitSection("Library access") {
        overview.libraries.forEach { lib ->
            val grant = overview.grants[lib.id].orEmpty().firstOrNull { it.userId == user.id }
            val level = accessOf(grant?.role)
            val uploadKind = lib.kind != "podcast"
            KitChoiceRow(
                "${lib.name} (${lib.kind})",
                AccessLevel.entries.map { it.name to it.label }, level.name,
                { v ->
                    when (AccessLevel.valueOf(v ?: AccessLevel.None.name)) {
                        AccessLevel.None -> if (grant != null) vm.removeGrant(lib.id, user.id)
                        AccessLevel.Listener -> vm.setGrant(lib.id, user.id, "listener", grant?.canDownload ?: true, false)
                        AccessLevel.LibraryAdmin -> vm.setGrant(lib.id, user.id, "library_admin", grant?.canDownload ?: true, uploadKind)
                    }
                },
                note = if (level == AccessLevel.LibraryAdmin && uploadKind) "Library admins can upload (needs storage allowance)." else null,
                tag = "access_${lib.id}",
            )
            if (level == AccessLevel.Listener && uploadKind) {
                KitSwitchRow("Can upload", null, grant?.canUpload == true, { vm.setGrant(lib.id, user.id, "listener", grant?.canDownload ?: true, it) }, tag = "upload_${lib.id}")
            }
        }
        if (overview.libraries.isEmpty()) Text("No libraries yet.", color = SbTheme.colors.muted, fontSize = 13.sp)
    }
}
