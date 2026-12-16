package com.woodarddigital.soundbucket.admin

import com.woodarddigital.soundbucket.core.model.AdminInvite
import com.woodarddigital.soundbucket.core.model.AdminLibrary
import com.woodarddigital.soundbucket.core.model.AdminUser
import com.woodarddigital.soundbucket.core.model.InviteGrant

/** Sizes for the allowance fields. Decimal, as the web (1 GB = 10^9 bytes). */
enum class SizeUnit(val factor: Long) { MB(1_000_000), GB(1_000_000_000) }

const val MAX_QUOTA_BYTES: Long = 1L shl 50

/** A number typed into a field plus its unit, to whole bytes; null when it isn't a valid allowance. */
fun parseSize(value: String, unit: SizeUnit): Long? {
    val text = value.trim().replace(',', '.')
    if (!Regex("^(\\d+\\.?\\d*|\\.\\d+)$").matches(text)) return null
    val n = text.toDoubleOrNull() ?: return null
    val bytes = Math.round(n * unit.factor)
    return bytes.takeIf { it in 0..MAX_QUOTA_BYTES }
}

/** The field value and unit that show [bytes] best: GB, or MB when under 1 GB. */
fun toField(bytes: Long): Pair<String, SizeUnit> {
    fun trim(d: Double) = (Math.round(d * 1000) / 1000.0).let { if (it == Math.floor(it)) it.toLong().toString() else it.toString() }
    return if (bytes in 1 until SizeUnit.GB.factor) trim(bytes.toDouble() / SizeUnit.MB.factor) to SizeUnit.MB
    else trim(bytes.toDouble() / SizeUnit.GB.factor) to SizeUnit.GB
}

/** An optional whole number from a field: blank is null (use the server default); anything else outside [range] is invalid. */
sealed interface OptionalInt {
    data object Blank : OptionalInt
    data class Value(val n: Int) : OptionalInt
    data object Invalid : OptionalInt
}

fun parseOptionalInt(text: String, range: IntRange): OptionalInt {
    val t = text.trim()
    if (t.isEmpty()) return OptionalInt.Blank
    val n = t.toIntOrNull() ?: return OptionalInt.Invalid
    return if (n in range) OptionalInt.Value(n) else OptionalInt.Invalid
}

/** How a person's access to one library reads in the admin screens. */
enum class AccessLevel(val label: String) { None("None"), Listener("Listener"), LibraryAdmin("Library admin") }

fun accessOf(role: String?): AccessLevel = when (role) {
    "listener" -> AccessLevel.Listener
    "library_admin" -> AccessLevel.LibraryAdmin
    else -> AccessLevel.None
}

/** "3 days", "today": how long an invite has left. */
fun expiresIn(expiresAt: Long, now: Long): String {
    val days = Math.ceil((expiresAt - now) / 86_400_000.0).toInt()
    return when {
        days <= 0 -> "Expires today"
        days == 1 -> "Expires in 1 day"
        else -> "Expires in $days days"
    }
}

/** One line for a pending invite: what it grants. */
fun inviteSummary(invite: AdminInvite, libraries: List<AdminLibrary>): String {
    val parts = mutableListOf<String>()
    invite.grants.forEach { g ->
        val name = libraries.firstOrNull { it.id == g.libraryId }?.name ?: "a library"
        parts += buildString {
            append(name).append(": ").append(accessOf(g.role).label.lowercase())
            if (g.canUpload == true) append(", can upload")
        }
    }
    if ((invite.maxLibraries ?: 0) > 0) parts += "${invite.maxLibraries} libraries"
    invite.maxStorageBytes?.takeIf { it > 0 }?.let { parts += com.woodarddigital.soundbucket.core.designsystem.formatBytes(it) }
    if (invite.canUseDrive == true) parts += "Google Drive"
    return parts.joinToString(" · ").ifEmpty { "No library access" }
}

/** Per-library choice on the New invite form. */
enum class InviteAccess(val label: String) {
    None("No access"),
    Listener("Listener"),
    ListenerUpload("Listener, can upload"),
    LibraryAdmin("Library admin"),
}

fun InviteAccess.toGrant(libraryId: String, canUploadKind: Boolean): InviteGrant? = when (this) {
    InviteAccess.None -> null
    InviteAccess.Listener -> InviteGrant(libraryId, "listener", true, if (canUploadKind) false else null)
    InviteAccess.ListenerUpload -> InviteGrant(libraryId, "listener", true, true)
    InviteAccess.LibraryAdmin -> InviteGrant(libraryId, "library_admin", true, if (canUploadKind) true else null)
}

/** Sort for the user list: admins first, then by shown name. */
fun List<AdminUser>.sortedForAdmin(): List<AdminUser> = sortedWith(compareByDescending<AdminUser> { it.isAdmin }.thenBy { it.shownName.lowercase() })

/** The text a Lidarr check row shows (the web card). */
fun lidarrErrorText(code: String?): String = when (code) {
    "lidarr_auth" -> "Lidarr refused the API key."
    "lidarr_unavailable" -> "SoundBucket can't reach Lidarr."
    null -> "Not reachable."
    else -> "Lidarr reported a problem."
}

/** Why "Delete files too" is not offered. */
fun purgeBlockedText(reason: String?, uploadsActive: Int): String? = when {
    reason == "read_only" -> "Storage is read-only"
    reason == "not_writable" -> "This library's location isn't writable"
    reason == "overlap" -> "Another library shares this location"
    uploadsActive > 0 -> "Finish or cancel the uploads into this library first"
    else -> null
}

/** The read-only type of a library, fixed at creation. A legacy book library with the sermons layout reads as Sermons. */
fun libraryTypeLabel(kind: String, bookLayout: String = "folders"): String = when {
    kind == "sermon" || (kind == "book" && bookLayout == "sermons") -> "Sermons"
    kind == "book" -> "Audiobooks"
    kind == "music" -> "Music"
    kind == "podcast" -> "Podcasts"
    else -> kind.replaceFirstChar { it.uppercase() }
}
