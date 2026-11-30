package com.woodarddigital.soundbucket.drive

import com.woodarddigital.soundbucket.core.model.DriveFolderEntry

/*
 * Pure folder-step logic (DRIVE-SIGNIN-SPEC S3, the web's `lib/drive/wizard.ts`): which connections need a folder, when
 * the browser is offered, and the breadcrumb. No state lives here; DriveConnectViewModel holds it.
 */

enum class BrowseTab { My, Shared }

data class Crumb(val id: String, val name: String)

/**
 * Server app with the narrow `file` scope: SoundBucket makes its own folder and asks for none. Every other mode and
 * scope (the server app at `read`/`write` included) needs a folder.
 */
fun serverFileScope(mode: String?, scopeLevel: String?): Boolean = mode == "server" && scopeLevel == "file"

/**
 * The scope that decides the folder step: the connection's own once it exists (the server's app scope can change after
 * someone connected), else the server app's current one.
 */
fun folderScope(connectionScope: String?, serverAppScope: String?): String? = connectionScope ?: serverAppScope

/** The folder browser is the default when the server offers it (`browse`) and the connection can see the person's folders. */
fun browserAvailable(browse: Boolean?, mode: String?, scopeLevel: String?): Boolean =
    browse == true && !serverFileScope(mode, scopeLevel)

/** The first crumb of a tab. A service account's "root" is what was shared with it. */
fun rootCrumb(tab: BrowseTab, mode: String?): Crumb = when {
    tab == BrowseTab.Shared -> Crumb("shared", "Shared drives")
    mode == "service_account" -> Crumb("root", "Shared with this account")
    else -> Crumb("root", "My Drive")
}

fun tabLabel(tab: BrowseTab, mode: String?): String = rootCrumb(tab, mode).name

/** Open a folder: add it to the path (opening the folder already at the end changes nothing). */
fun pushCrumb(crumbs: List<Crumb>, next: Crumb): List<Crumb> = if (crumbs.lastOrNull()?.id == next.id) crumbs else crumbs + next

/** Tap a crumb: go back to it, dropping everything after it. An out-of-range index changes nothing. */
fun popToCrumb(crumbs: List<Crumb>, index: Int): List<Crumb> = if (index !in crumbs.indices) crumbs else crumbs.take(index + 1)

/** "Use this folder" is only for a real folder, not the My Drive root or the Shared drives list. */
fun canUseFolder(crumbs: List<Crumb>): Boolean = crumbs.size > 1

/** What the browser shows. Held by the view model so system back can pop the path and a rotation keeps the place. */
data class FolderBrowserState(
    /** The connection this browser lists; a different connection starts a fresh browser. */
    val connectionId: String? = null,
    val tab: BrowseTab = BrowseTab.My,
    val crumbs: List<Crumb> = listOf(rootCrumb(BrowseTab.My, null)),
    val entries: List<DriveFolderEntry> = emptyList(),
    val nextPageToken: String? = null,
    val sharedAvailable: Boolean = true,
    val loading: Boolean = false,
    val loadingMore: Boolean = false,
    val loaded: Boolean = false,
    val error: String? = null,
) {
    val current: Crumb get() = crumbs.last()
    val usable: Boolean get() = canUseFolder(crumbs)

    companion object {
        fun start(connectionId: String, mode: String?) = FolderBrowserState(connectionId, crumbs = listOf(rootCrumb(BrowseTab.My, mode)))
    }
}

/** The empty-level sentence (the web's FolderBrowser). */
fun emptyFolderText(state: FolderBrowserState): String = when {
    state.usable -> "No folders here. Use this folder if your audio files are directly inside it."
    state.tab == BrowseTab.Shared -> "There are no Shared drives to show."
    else -> "No folders here."
}
