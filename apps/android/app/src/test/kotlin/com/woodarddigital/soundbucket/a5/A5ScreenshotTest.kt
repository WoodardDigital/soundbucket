package com.woodarddigital.soundbucket.a5

import com.woodarddigital.soundbucket.account.AccountActions
import com.woodarddigital.soundbucket.account.AccountContent
import com.woodarddigital.soundbucket.account.AccountUiState
import com.woodarddigital.soundbucket.admin.AdminContent
import com.woodarddigital.soundbucket.admin.AdminTab
import com.woodarddigital.soundbucket.admin.AdminUiState
import com.woodarddigital.soundbucket.admin.AuditContent
import com.woodarddigital.soundbucket.admin.AuditUiState
import com.woodarddigital.soundbucket.admin.BandwidthContent
import com.woodarddigital.soundbucket.admin.NoAdminCommands
import com.woodarddigital.soundbucket.core.data.AdminOverview
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.model.*
import com.woodarddigital.soundbucket.drive.DriveConnectContent
import com.woodarddigital.soundbucket.drive.DriveConnectUiState
import com.woodarddigital.soundbucket.drive.DriveHomeActions
import com.woodarddigital.soundbucket.drive.DriveHomeContent
import com.woodarddigital.soundbucket.drive.DriveHomeUiState
import com.woodarddigital.soundbucket.drive.DriveLibraryContent
import com.woodarddigital.soundbucket.drive.DriveLibraryUiState
import com.woodarddigital.soundbucket.drive.WizardStep
import com.woodarddigital.soundbucket.drive.Crumb
import com.woodarddigital.soundbucket.drive.FolderBrowserState
import com.woodarddigital.soundbucket.library.LibraryActions
import com.woodarddigital.soundbucket.library.LibraryContent
import com.woodarddigital.soundbucket.library.LibraryRole
import com.woodarddigital.soundbucket.library.LibraryUiState
import com.woodarddigital.soundbucket.library.UploadRow
import com.woodarddigital.soundbucket.requests.MyRequestsActions
import com.woodarddigital.soundbucket.requests.MyRequestsContent
import com.woodarddigital.soundbucket.requests.MyRequestsUiState
import com.woodarddigital.soundbucket.requests.NewRequestActions
import com.woodarddigital.soundbucket.requests.NewRequestContent
import com.woodarddigital.soundbucket.requests.NewRequestUiState
import com.woodarddigital.soundbucket.requests.QueueActionsUi
import com.woodarddigital.soundbucket.requests.QueueContent
import com.woodarddigital.soundbucket.requests.QueueUiState
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.upload.UnfinishedUpload
import com.woodarddigital.soundbucket.upload.UploadActions
import com.woodarddigital.soundbucket.upload.UploadContent
import com.woodarddigital.soundbucket.upload.UploadForm
import com.woodarddigital.soundbucket.upload.UploadUiState
import com.woodarddigital.soundbucket.core.upload.PickedFile
import com.woodarddigital.soundbucket.core.upload.RunPhase
import com.woodarddigital.soundbucket.core.upload.UploadRunState
import org.junit.Test

/** The A5 screens in the three palettes. Fixed dates and numbers, so the pictures never change by themselves. */
class A5ScreenshotTest : ScreenshotTest() {
    private val tall = ScreenSize.phoneTall(1700)
    private val long = ScreenSize.phoneTall(2300)
    private val T0 = 1_760_000_000_000L

    private val libs = listOf(
        MeLibrary("b1", "Audiobooks", "book", "library_admin", true, true, true),
        MeLibrary("m1", "Music", "music", "listener", true, true, true),
        MeLibrary("m2", "Drive music", "music", "listener", true, true, true, "gdrive", true),
    )
    private fun me(admin: Boolean = false, totp: Boolean = false) = MeSnapshot(
        user = A5Rig.user(admin, totp), libraries = libs,
        preferences = UserPreferences(homeFilter = "music", theme = "classic", classicScheme = "dark", musicView = "artists"),
        quota = QuotaView(5, 2, 20_000_000_000, 6_400_000_000, false),
        uploads = UploadsAvailability(true, null, true, "limit_reached", 52_428_800, 4_294_967_296, 500),
    )

    @Test fun library() = screenshots.assertScreen("a5_library", size = tall) {
        LibraryContent(
            LibraryUiState(
                loaded = true, role = LibraryRole.LibraryAdmin, downloadedBytes = 1_240_000_000, uploadRow = UploadRow.On, showDrive = true,
                showMyRequests = true, showApproverRequests = true, pendingApprovals = 3,
                storage = StorageSummary(
                    listOf(StorageLibrary("b1", "Audiobooks", "book", 4_100_000_000, 40), StorageLibrary("m1", "Music", "music", 2_300_000_000, 900), StorageLibrary("m2", "Drive music", "music", 800_000_000, 120, "gdrive")),
                    StorageAllowance(6_400_000_000, 20_000_000_000), 7_200_000_000, StorageTotals(6_400_000_000, 800_000_000),
                ),
            ),
            LibraryActions(),
        )
    }

    @Test fun account() = screenshots.assertScreen("a5_account", size = long) {
        AccountContent(
            AccountUiState(
                me = me(totp = true),
                sessions = listOf(
                    SessionInfo("s1", "device", "Pixel 9 (Android)", null, null, T0, T0, 0, 0, true),
                    SessionInfo("s2", "web", null, "Firefox on Linux", null, T0, T0 - 3_600_000, 0, 0, false),
                ),
            ),
            AccountActions(),
        )
    }

    private val users = listOf(
        AdminUser("u0", "alice", "Alice", null, true, false, true, T0),
        AdminUser("u1", "bob", "Bob", "Cousin Bob", false, false, false, T0, 2, 10_000_000_000, 3_200_000_000, 1, true, null, 1, "approval", 5),
        AdminUser("u2", "carol", null, null, false, true, true, T0),
    )
    private val adminLibs = listOf(
        AdminLibrary("b1", "Audiobooks", "book", "books/"),
        AdminLibrary("m1", "Music", "music", "music/", AdminLibraryOwner("u1", "bob"), PurgeState("purge_failed", "j", PurgeCount(10, 100), PurgeCount(6, 60), PurgeCount(4, 40), 4, "storage_error")),
        AdminLibrary("p1", "Podcasts", "podcast", "pods/"),
    )
    private val overview = AdminOverview(
        users, adminLibs,
        listOf(AdminInvite("i1", "ok", T0 + 3 * 86_400_000L, listOf(InviteGrant("b1", "listener", true, true)), false, 1, 5_000_000_000)),
        mapOf("b1" to listOf(AdminGrant("b1", "u1", "listener", true, true))),
        mapOf("b1" to LibraryListItem("b1", "Audiobooks", "book", 40, LastScan(T0, "ok"))),
    )
    private val adminState = AdminUiState(loading = false, overview = overview, requestsEnabled = true, driveEnabled = true)

    @Test fun adminUsers() = screenshots.assertScreen("a5_admin_users") { AdminContent(adminState, NoAdminCommands, {}) }

    @Test fun adminUserDetail() = screenshots.assertScreen("a5_admin_user_detail", size = ScreenSize.phoneTall(2300)) {
        AdminContent(adminState.copy(selectedUserId = "u1"), NoAdminCommands, {})
    }

    @Test fun adminInvites() = screenshots.assertScreen("a5_admin_invites", size = ScreenSize.phoneTall(1900)) {
        AdminContent(adminState.copy(tab = AdminTab.Invites), NoAdminCommands, {})
    }

    @Test fun adminLibraries() = screenshots.assertScreen("a5_admin_libraries", size = ScreenSize.phoneTall(1500)) {
        AdminContent(
            adminState.copy(
                tab = AdminTab.Libraries,
                uploads = AdminUploadsResponse(false, true, "rules", listOf(AdminUploadSession("up1", "b1", "Audiobooks", "open", 120_000_000, T0, AdminUploadUser("u1", "bob"), emptyList()))),
            ),
            NoAdminCommands, {},
        )
    }

    @Test fun adminRequestsTab() = screenshots.assertScreen("a5_admin_lidarr") {
        AdminContent(
            adminState.copy(
                tab = AdminTab.Requests,
                lidarr = AdminLidarrStatus(true, true, "2.9.6", true, LidarrProfile("Lossless", true), LidarrProfile("Standard", false), null, LidarrWebhook(T0, "Download"), true, 4, 2),
            ),
            NoAdminCommands, {},
        )
    }

    @Test fun adminForbidden() = screenshots.assertScreen("a5_admin_forbidden") { AdminContent(AdminUiState(loading = false, forbidden = true), NoAdminCommands, {}) }

    @Test fun bandwidth() = screenshots.assertScreen("a5_admin_bandwidth", size = ScreenSize.phoneTall(1300)) {
        val by = UsageBySource(300_000_000, 100_000_000, 0, 900_000_000)
        BandwidthContent(
            false,
            AdminUsage(
                T0, UsageTotals(120_000_000, 800_000_000, 2_400_000_000, 9_000_000_000, by),
                (1..30).map { UsageDay("2025-11-%02d".format(it), (it * 37L % 11 + 1) * 10_000_000) },
                listOf(UsageUser("u1", "bob", "Cousin Bob", 50_000_000, 300_000_000, 1_000_000_000, 4_000_000_000, by), UsageUser("u0", "alice", null, 0, 0, 0, 10, UsageBySource())),
            ),
            null, {},
        )
    }

    @Test fun audit() = screenshots.assertScreen("a5_admin_audit", size = ScreenSize.phoneTall(1100)) {
        AuditContent(
            AuditUiState(
                loading = false, action = "login.fail", users = users,
                events = listOf(AuditEvent(3, T0, "u1", "u1", "login.fail", "10.0.0.5"), AuditEvent(2, T0 - 60_000, null, "u1", "login.fail", "10.0.0.5"), AuditEvent(1, T0 - 120_000, "u0", "u1", "user.update")),
                nextBefore = 1,
            ),
            {}, {}, {}, {},
        )
    }

    private val picked = listOf(PickedFile("u1", "01 - Dune.m4b", 612_000_000), PickedFile("u2", "cover.jpg", 400_000), PickedFile("u3", "notes.txt", 3_000))
    private val uploadBase = UploadUiState(
        loaded = true, row = UploadRow.On, libraries = libs.take(2), canCreateLibraries = true, selectedLibraryId = "b1", chunkMb = 50,
        uploaded = listOf(UploadedGroup("g1", "b1", "Frank Herbert/Dune", "Dune", "it1", 3, 612_400_000, T0, PersonRefLite("u1", "bob"), true)),
    )

    @Test fun upload() = screenshots.assertScreen("a5_upload", size = ScreenSize.phoneTall(2200)) {
        UploadContent(
            uploadBase.copy(
                picked = picked, perFileErrors = listOf(null, null, "Not an audiobook file type"), form = UploadForm(title = "Dune", author = "Frank Herbert"),
                unfinished = listOf(UnfinishedUpload(UploadSession("s1", "b1", "open"), "Audiobooks", false, 4, 12)),
            ),
            UploadActions(),
        )
    }

    @Test fun uploadRunning() = screenshots.assertScreen("a5_upload_running", size = ScreenSize.phoneTall(1500)) {
        UploadContent(
            uploadBase.copy(
                runs = listOf(
                    UploadRunState("s2", "Audiobooks", RunPhase.Sending, 612_000_000, 240_000_000, "01 - Dune.m4b"),
                    UploadRunState("s3", "Music", RunPhase.Problem, 10, 5, null, "Some files weren't sent.", mapOf("f" to "Not enough storage allowance.")),
                    UploadRunState("s4", "Music", RunPhase.Paused, 100, 40, "a.flac", "Paused, waiting for a connection."),
                ),
            ),
            UploadActions(),
        )
    }

    @Test fun uploadOff() = screenshots.assertScreen("a5_upload_off") {
        UploadContent(UploadUiState(loaded = true, row = UploadRow.Off("Turned off: storage is read-only"), offText = "This server's storage is read-only."), UploadActions())
    }

    private val conn = DriveConnection("c1", "service_account", "Family music", "read", "connected", null, null, "sa@proj.iam.gserviceaccount.com", T0, T0, listOf(DriveLibraryRef("m2", "Drive music")))

    @Test fun driveHome() = screenshots.assertScreen("a5_drive_home", size = ScreenSize.phoneTall(1200)) {
        DriveHomeContent(
            DriveHomeUiState(
                loading = false, status = DriveStatus(true, true, listOf("service_account", "byo"), null, null, null, 1, false, false),
                connections = listOf(conn, conn.copy(id = "c2", mode = "byo", label = "", accountEmail = "me@example.com", saEmail = null, status = "needs_reconnect", statusDetail = "grant_revoked", lastOkAt = null, libraries = emptyList())),
                libraries = listOf(libs[2]),
            ),
            DriveHomeActions(),
        )
    }

    @Test fun driveConnectKey() = screenshots.assertScreen("a5_drive_connect_key", size = ScreenSize.phoneTall(1100)) {
        DriveConnectContent(
            DriveConnectUiState(
                step = WizardStep.Connect, loading = false, mode = "service_account", keyEmail = "sa@proj.iam.gserviceaccount.com", keyText = "{}",
                status = DriveStatus(true, true, listOf("service_account"), null, null, null, 0, false, false),
            ),
            null, {}, {}, {},
        )
    }

    @Test fun driveConnectShare() = screenshots.assertScreen("a5_drive_connect_share", size = ScreenSize.phoneTall(1100)) {
        DriveConnectContent(
            DriveConnectUiState(loading = false, understood = true, status = DriveStatus(true, true, listOf("service_account"), null, null, null, 0, false, false)),
            null, {}, {}, {},
        )
    }

    @Test fun driveConnectKindPodcast() = screenshots.assertScreen("a5_drive_connect_kind_podcast", size = ScreenSize.phoneTall(1500)) {
        DriveConnectContent(
            DriveConnectUiState(
                step = WizardStep.Folder, loading = false, mode = "server", kind = "podcast", libraryName = "Shows",
                status = DriveStatus(true, true, listOf("server"), DriveServerApp(true, "write"), null, null, 0, false, false, browse = true),
                connection = DriveConnection("c1", "server", "", "write", "connected", null, "me@example.com", null, T0, T0, emptyList()),
                folderCheck = DriveFolderCheck(name = "Shows", driveType = "my", writable = true, podcastAllowed = true),
                chosenFolder = "f1",
            ),
            null, {}, {}, {},
        )
    }

    @Test fun driveConnectBrowse() = screenshots.assertScreen("a5_drive_connect_browse", size = ScreenSize.phoneTall(1500)) {
        DriveConnectContent(
            DriveConnectUiState(
                step = WizardStep.Folder, loading = false, mode = "server",
                status = DriveStatus(true, true, listOf("server"), DriveServerApp(true, "write"), null, null, 0, false, false, browse = true),
                connection = DriveConnection("c1", "server", "", "write", "connected", null, "me@example.com", null, T0, T0, emptyList()),
                browser = FolderBrowserState(
                    "c1",
                    crumbs = listOf(Crumb("root", "My Drive"), Crumb("F1aaaaaaaaaa", "Audio")),
                    entries = listOf(DriveFolderEntry("F2", "Audiobooks"), DriveFolderEntry("F3", "Music"), DriveFolderEntry("F4", "Podcasts archive")),
                    nextPageToken = "t", loaded = true,
                ),
            ),
            null, {}, {}, {},
        )
    }

    @Test fun driveLibrary() = screenshots.assertScreen("a5_drive_library", size = ScreenSize.phoneTall(1800)) {
        DriveLibraryContent(
            DriveLibraryUiState(
                loading = false, name = "Drive music", connection = conn, owner = true,
                status = DriveLibraryStatus("connected", null, null, "Family music", "read", false, "service_account_needs_shared_drive", T0, T0, 1204),
                grants = listOf(LibraryGrant("u1", "bob", "listener", true, false, T0)),
            ),
            null, {}, {},
        )
    }

    private fun req(id: String, status: String, progress: Double? = null, mine: Boolean = true, extra: MusicRequestView.() -> MusicRequestView = { this }) =
        MusicRequestView(id, "m$id", "Abbey Road $id", "The Beatles", 1969, "Album", null, status, progress, null, null, null, RequesterRef("u1", "bob"), mine, T0, T0, null, null).extra()

    @Test fun myRequests() = screenshots.assertScreen("a5_requests_mine", size = tall) {
        MyRequestsContent(
            MyRequestsUiState(
                loading = false, config = RequestsConfig(true, true, "approval", 3, 5, false),
                rows = listOf(
                    req("1", "pending_approval"), req("2", "downloading", 0.42), req("3", "available") .copy(itemId = "al1"),
                    req("4", "rejected").copy(reason = "Not for this library"), req("5", "stalled", mine = false),
                ),
            ),
            MyRequestsActions(),
        )
    }

    @Test fun myRequestsEmpty() = screenshots.assertScreen("a5_requests_empty") {
        MyRequestsContent(MyRequestsUiState(loading = false, config = RequestsConfig(true, true, "auto", null, 5, false)), MyRequestsActions())
    }

    @Test fun newRequest() = screenshots.assertScreen("a5_requests_new", size = ScreenSize.phoneTall(1100)) {
        NewRequestContent(
            NewRequestUiState(
                query = "abbey", config = RequestsConfig(true, true, "approval", 3, 5, false), configKnown = true,
                results = listOf(
                    RequestSearchResult("a", "Abbey Road", "The Beatles", 1969, "Album", emptyList(), null, null, null),
                    RequestSearchResult("b", "Abbey Road Sessions", "Kylie Minogue", 2012, "Album", listOf("Live"), null, "al9", null),
                    RequestSearchResult("c", "Abbey Road EP", "The Beatles", 1969, "EP", emptyList(), null, null, RequestRef("r1", "sent")),
                ),
            ),
            NewRequestActions(),
        )
    }

    @Test fun queue() = screenshots.assertScreen("a5_requests_queue", size = tall) {
        QueueContent(
            QueueUiState(loading = false, rows = listOf(req("1", "pending_approval"), req("2", "pending_approval", mine = false), req("3", "pending_approval")), hasMore = true),
            QueueActionsUi(),
        )
    }
}
