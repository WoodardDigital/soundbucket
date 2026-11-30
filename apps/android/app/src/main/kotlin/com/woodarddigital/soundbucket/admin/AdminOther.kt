package com.woodarddigital.soundbucket.admin

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.common.KitChoiceRow
import com.woodarddigital.soundbucket.common.KitFact
import com.woodarddigital.soundbucket.common.KitPill
import com.woodarddigital.soundbucket.common.KitSection
import com.woodarddigital.soundbucket.common.KitSwitchRow
import com.woodarddigital.soundbucket.common.KitTextAction
import com.woodarddigital.soundbucket.core.data.AdminRepository
import com.woodarddigital.soundbucket.core.designsystem.SbErrorBanner
import com.woodarddigital.soundbucket.core.designsystem.SbErrorState
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatBytes
import com.woodarddigital.soundbucket.core.designsystem.timeAgo
import com.woodarddigital.soundbucket.core.model.AdminLidarrStatus
import com.woodarddigital.soundbucket.core.model.AdminUsage
import com.woodarddigital.soundbucket.core.model.CreateInviteRequest
import com.woodarddigital.soundbucket.core.model.InviteGrant

@Composable
internal fun InvitesTab(state: AdminUiState, vm: AdminCommands) {
    val c = SbTheme.colors
    val overview = state.overview ?: return
    val now = remember { System.currentTimeMillis() }
    val libs = overview.libraries
    val access = remember(libs.map { it.id }) { mutableStateMapOfAccess(libs.map { it.id }) }
    var maxLibs by remember { mutableStateOf("0") }
    var size by remember { mutableStateOf("0") }
    var unit by remember { mutableStateOf(SizeUnit.GB) }
    var drive by remember { mutableStateOf(false) }
    var driveCap by remember { mutableStateOf("") }
    var requests by remember { mutableStateOf("off") }
    var perDay by remember { mutableStateOf("") }
    var days by remember { mutableStateOf(7) }
    val libsValue = maxLibs.trim().toIntOrNull()?.takeIf { it in 0..50 }
    val bytes = parseSize(size, unit)
    val cap = parseOptionalInt(driveCap, 0..50)
    val day = parseOptionalInt(perDay, 0..10_000)
    val valid = libsValue != null && bytes != null && cap != OptionalInt.Invalid && day != OptionalInt.Invalid
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        val pending = overview.invites.filter { it.status == "ok" }
        KitSection("Pending invites") {
            if (pending.isEmpty()) Text("No pending invites.", color = c.muted, fontSize = 13.sp)
            pending.forEach { inv ->
                Column(Modifier.fillMaxWidth().padding(vertical = 6.dp).testTag("invite_${inv.id}")) {
                    Text(inviteSummary(inv, libs), color = c.text, fontSize = 14.sp)
                    Text(expiresIn(inv.expiresAt, now), color = c.muted, fontSize = 12.sp)
                    KitTextAction("Revoke", { vm.revokeInvite(inv.id) }, danger = true)
                }
            }
        }
        KitSection("New invite") {
            libs.forEach { lib ->
                val uploadKind = lib.kind != "podcast"
                val options = InviteAccess.entries.filter { uploadKind || it != InviteAccess.ListenerUpload }
                KitChoiceRow(lib.name, options.map { it.name to it.label }, (access[lib.id] ?: InviteAccess.None).name, { access[lib.id] = InviteAccess.valueOf(it ?: "None") })
            }
            SbTextField("Libraries they can create (0 to 50)", maxLibs, { maxLibs = it }, keyboardType = KeyboardType.Number)
            Row(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Bottom) {
                SbTextField("Storage allowance", size, { size = it }, Modifier.weight(1f), keyboardType = KeyboardType.Decimal)
                SizeUnit.entries.forEach { u -> com.woodarddigital.soundbucket.core.designsystem.SbChip(u.name, unit == u, { unit = u }) }
            }
            if (state.driveEnabled) {
                KitSwitchRow("Can connect Google Drive", null, drive, { drive = it })
                if (drive) SbTextField("Google Drive libraries (blank for the server default)", driveCap, { driveCap = it }, keyboardType = KeyboardType.Number)
            }
            if (state.requestsEnabled) {
                KitChoiceRow("Album requests", listOf("off" to "Off", "approval" to "Needs approval", "auto" to "Automatic"), requests, { requests = it ?: "off" })
                if (requests != "off") SbTextField("Requests per day (blank for the server default)", perDay, { perDay = it }, keyboardType = KeyboardType.Number)
            }
            KitChoiceRow("Link expires after", listOf("1" to "1 day", "7" to "7 days", "30" to "30 days"), days.toString(), { days = it?.toInt() ?: 7 })
            state.dialogError?.let { SbErrorBanner(it) }
            SbPrimaryButton(
                "Create invite link",
                {
                    val grants = libs.mapNotNull { lib -> (access[lib.id] ?: InviteAccess.None).toGrant(lib.id, lib.kind != "podcast") }
                    vm.createInvite(
                        CreateInviteRequest(
                            expiresInHours = days * 24, grants = grants,
                            maxLibraries = libsValue?.takeIf { it > 0 }, maxStorageBytes = bytes?.takeIf { it > 0 },
                            canUseDrive = if (state.driveEnabled && drive) true else null,
                            maxDriveLibraries = if (state.driveEnabled && drive) (cap as? OptionalInt.Value)?.n else null,
                            musicRequests = if (state.requestsEnabled && requests != "off") requests else null,
                            musicRequestsPerDay = if (state.requestsEnabled && requests != "off") (day as? OptionalInt.Value)?.n else null,
                        ),
                    )
                },
                Modifier.padding(top = 8.dp), enabled = valid && !state.busy, loading = state.busy,
            )
        }
    }
}

private fun mutableStateMapOfAccess(ids: List<String>) = androidx.compose.runtime.mutableStateMapOf<String, InviteAccess>().also { m -> ids.forEach { m[it] = InviteAccess.None } }

@Composable
internal fun BandwidthTab(vm: BandwidthViewModel = hiltViewModel()) {
    val s by vm.state.collectAsStateWithLifecycle()
    BandwidthContent(s.loading, s.usage, s.error, vm::load)
}

@Composable
fun BandwidthContent(loading: Boolean, usage: AdminUsage?, error: String?, onRetry: () -> Unit) {
    val c = SbTheme.colors
    when {
        loading && usage == null -> SbLoading()
        usage == null -> SbErrorState(error ?: "Couldn't load bandwidth.", onRetry)
        else -> Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            KitSection("Everyone") {
                KitFact("Today", formatBytes(usage.overall.today))
                KitFact("7 days", formatBytes(usage.overall.last7d))
                KitFact("30 days", formatBytes(usage.overall.last30d))
                KitFact("All time", formatBytes(usage.overall.allTime))
            }
            KitSection("Last 30 days") {
                val max = usage.daily.maxOfOrNull { it.bytes }?.coerceAtLeast(1) ?: 1
                Row(Modifier.fillMaxWidth().height(72.dp).testTag("bandwidth_chart"), horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.Bottom) {
                    usage.daily.forEach { d ->
                        Box(Modifier.weight(1f).fillMaxHeight((d.bytes.toFloat() / max).coerceIn(0.02f, 1f)).background(c.accent))
                    }
                }
                Text("Streams played straight from the bucket are estimated from listening time; the rest is measured.", color = c.muted, fontSize = 12.sp, modifier = Modifier.padding(top = 8.dp))
            }
            KitSection("By person") {
                usage.users.forEach { u ->
                    Column(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
                        Text(u.adminLabel?.takeIf { it.isNotBlank() } ?: u.username, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                        Text(
                            "7 days ${formatBytes(u.last7d)} · 30 days ${formatBytes(u.last30d)} · all time ${formatBytes(u.allTime)}",
                            color = c.muted, fontSize = 12.sp,
                        )
                        Text("Measured ${formatBytes(u.bySource.measured)} · estimated ${formatBytes(u.bySource.stream_estimated)} (30 days)", color = c.muted, fontSize = 12.sp)
                    }
                }
            }
        }
    }
}

@Composable
internal fun RequestsTab(state: AdminUiState, onOpenQueue: () -> Unit) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        state.lidarr?.let { LidarrCard(it) }
        SbSecondaryButton("Open the request queue", onOpenQueue, Modifier.padding(horizontal = 16.dp))
    }
}

/** The Lidarr status card: what is connected and what is not, with the counts. */
@Composable
fun LidarrCard(status: AdminLidarrStatus) {
    KitSection("Lidarr") {
        if (!status.configured) {
            Text("Album requests are not set up on this server.", color = SbTheme.colors.muted, fontSize = 13.sp)
            return@KitSection
        }
        Check(if (status.reachable) "Lidarr connected${status.version?.let { " ($it)" } ?: ""}" else "Lidarr isn't reachable. ${lidarrErrorText(status.error)}", status.reachable)
        Check("Music folder", status.rootFolderOk)
        Check("Quality profile${status.qualityProfile.name?.let { ": $it" } ?: ""}", status.qualityProfile.ok)
        Check("Metadata profile${status.metadataProfile.name?.let { ": $it" } ?: ""}", status.metadataProfile.ok)
        Check(
            if (status.lastWebhook != null) "Instant pickup (last event ${timeAgo(status.lastWebhook!!.at)})" else "Instant pickup webhook",
            status.lastWebhook != null && status.webhookEnabled != false,
        )
        Text("${status.openRequests} open requests · ${status.pendingApproval} waiting for approval", color = SbTheme.colors.text2, fontSize = 13.sp, modifier = Modifier.padding(top = 6.dp))
    }
}

@Composable
private fun Check(text: String, ok: Boolean) {
    val c = SbTheme.colors
    Row(Modifier.padding(vertical = 3.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        KitPill(if (ok) "OK" else "Fix", danger = !ok, accent = ok)
        Text(text, color = c.text, fontSize = 14.sp, modifier = Modifier.weight(1f))
    }
}

@Composable
internal fun AuditTab(vm: AuditViewModel = hiltViewModel()) {
    val s by vm.state.collectAsStateWithLifecycle()
    AuditContent(s, vm::setAction, vm::setUser, vm::loadMore, vm::load)
}

@Composable
fun AuditContent(
    s: AuditUiState,
    onAction: (String?) -> Unit,
    onUser: (com.woodarddigital.soundbucket.core.model.AdminUser?) -> Unit,
    onMore: () -> Unit,
    onRetry: () -> Unit,
) {
    val c = SbTheme.colors
    var picking by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 32.dp)) {
        KitSection("Filters") {
            Text("Action: ${s.action ?: "any"}", color = c.text, fontSize = 14.sp)
            Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                KitTextAction("Choose action", { picking = true })
                if (s.action != null) KitTextAction("Clear", { onAction(null) })
            }
            KitChoiceRow("About", listOf<Pair<String?, String>>(null to "Anyone") + s.users.map { it.id to it.shownName }, s.user?.id, { id -> onUser(s.users.firstOrNull { it.id == id }) })
        }
        when {
            s.loading && s.events.isEmpty() -> SbLoading()
            s.error != null && s.events.isEmpty() -> SbErrorState(s.error, onRetry)
            else -> {
                Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    s.events.forEach { e ->
                        Column(Modifier.fillMaxWidth().testTag("audit_${e.id}")) {
                            Text(e.action, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                            val who = s.users.firstOrNull { it.id == e.targetUserId }?.shownName
                            Text(listOfNotNull(timeAgo(e.at), who?.let { "about $it" }, e.ip).joinToString(" · "), color = c.muted, fontSize = 12.sp)
                        }
                    }
                    if (s.events.isEmpty()) Text("No events match.", color = c.muted, fontSize = 13.sp)
                    if (s.nextBefore != null) SbSecondaryButton("Load more", onMore, enabled = !s.loadingMore)
                }
            }
        }
    }
    if (picking) {
        com.woodarddigital.soundbucket.common.KitConfirmDialog("Filter by action", "", "Close", { picking = false }, { picking = false }, dismissLabel = "Cancel") {
            Column(Modifier.verticalScroll(rememberScrollState()).height(320.dp)) {
                AdminRepository.AUDIT_ACTIONS.forEach { a ->
                    KitTextAction(a, { onAction(a); picking = false })
                }
            }
        }
    }
}
