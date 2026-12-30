package com.woodarddigital.soundbucket.library

import com.woodarddigital.soundbucket.core.data.LibraryKind
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.model.MeLibrary

/** The role pill at the top of the Library screen. */
enum class LibraryRole(val label: String, val note: String) {
    Admin("Admin", "Admin tools are in the Admin tab."),
    LibraryAdmin("Library admin", "Library admins can upload (within their storage allowance) and manage the libraries granted to them."),
    Listener("Listener", "Listeners can play and download. Ask an admin if you need to add media."),
}

fun roleOf(me: MeSnapshot): LibraryRole = when {
    me.user?.isAdmin == true -> LibraryRole.Admin
    me.reachableLibraries.any { it.role == "library_admin" } -> LibraryRole.LibraryAdmin
    else -> LibraryRole.Listener
}

/** The Upload row on the Library screen: hidden, on, or (for admins only) shown as off with the reason. */
sealed interface UploadRow {
    data object Hidden : UploadRow
    data object On : UploadRow
    data class Off(val reason: String) : UploadRow
}

/** Libraries a person can upload to: not podcasts; every library for an admin, else the ones with `canUpload`. */
fun uploadLibraries(me: MeSnapshot): List<MeLibrary> =
    me.reachableLibraries.filter { it.kind != LibraryKind.PODCAST && (me.user?.isAdmin == true || it.canUpload == true) }

fun uploadRowOf(me: MeSnapshot): UploadRow {
    val uploads = me.uploads ?: return UploadRow.Hidden
    if (!uploads.available) {
        if (me.user?.isAdmin != true) return UploadRow.Hidden
        return UploadRow.Off(
            if (uploads.unavailableReason == "read_only") "Turned off: storage is read-only" else "Turned off: uploads are disabled",
        )
    }
    return if (uploadLibraries(me).isNotEmpty() || uploads.canCreateLibraries) UploadRow.On else UploadRow.Hidden
}

/** The panel text when uploads are off for the whole server. */
fun uploadsOffText(reason: String?): String = when (reason) {
    "read_only" -> "This server's storage is read-only."
    else -> "An admin has turned uploads off."
}
