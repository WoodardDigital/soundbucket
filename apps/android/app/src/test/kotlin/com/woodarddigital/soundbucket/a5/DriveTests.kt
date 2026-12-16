package com.woodarddigital.soundbucket.a5

import com.woodarddigital.soundbucket.core.data.AuthorizeResult
import com.woodarddigital.soundbucket.core.data.CONFIRM_EXPIRED
import com.woodarddigital.soundbucket.core.data.DriveReturn
import com.woodarddigital.soundbucket.core.data.DriveReturns
import com.woodarddigital.soundbucket.core.data.KeyCheck
import com.woodarddigital.soundbucket.core.data.checkServiceAccountKey
import com.woodarddigital.soundbucket.core.data.parseDriveFolder
import com.woodarddigital.soundbucket.core.data.parseDriveReturn
import com.woodarddigital.soundbucket.drive.DriveConnectViewModel
import com.woodarddigital.soundbucket.drive.DriveHomeViewModel
import com.woodarddigital.soundbucket.drive.WizardStep
import com.woodarddigital.soundbucket.drive.BrowseTab
import com.woodarddigital.soundbucket.drive.Crumb
import com.woodarddigital.soundbucket.drive.DriveConnectUiState
import com.woodarddigital.soundbucket.drive.FolderBrowserState
import com.woodarddigital.soundbucket.drive.browserAvailable
import com.woodarddigital.soundbucket.drive.canUseFolder
import com.woodarddigital.soundbucket.drive.emptyFolderText
import com.woodarddigital.soundbucket.drive.folderScope
import com.woodarddigital.soundbucket.drive.popToCrumb
import com.woodarddigital.soundbucket.drive.pushCrumb
import com.woodarddigital.soundbucket.drive.rootCrumb
import com.woodarddigital.soundbucket.drive.serverFileScope
import com.woodarddigital.soundbucket.core.model.DriveConnection
import com.woodarddigital.soundbucket.core.model.DriveServerApp
import com.woodarddigital.soundbucket.core.model.DriveStatus
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.managementMessage
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

private const val CONN = """{"connection":{"id":"c1","mode":"byo","label":"x","scopeLevel":"read","status":"connected","accountEmail":"me@example.com","saEmail":null,"statusDetail":null,"connectedAt":1,"lastOkAt":2,"libraries":[]}}"""
private const val STATUS = """{"enabled":true,"canConnect":true,"modes":["service_account","byo"],"serverApp":null,"redirectUri":"https://sb.example/api/drive/oauth/callback","maxLibraries":null,"ownedLibraries":0,"readOnly":false,"pickerAvailable":false}"""

class DriveLinkTest {
    @Test fun appReturnWithConfirmCode() {
        val r = parseDriveReturn("soundbucket://drive/connected?connection=c1&result=pending&confirm=abc-123")!!
        assertEquals("c1", r.connectionId)
        assertEquals("pending", r.result)
        assertEquals("abc-123", r.confirm)
        assertTrue(r.pending)
        assertFalse(r.ok)
    }

    @Test fun failuresCarryTheReasonAndNoCode() {
        val r = parseDriveReturn("soundbucket://drive/connected?connection=c1&result=denied&reason=oauth_denied")!!
        assertEquals("denied", r.result)
        assertEquals("oauth_denied", r.reason)
        assertNull(r.confirm)
        assertFalse(r.pending)
    }

    @Test fun aPendingReturnWithoutACodeIsNotPending() {
        assertFalse(parseDriveReturn("soundbucket://drive/connected?connection=c1&result=pending")!!.pending)
    }

    @Test fun webPathsAndOtherLinksAreHandledOrIgnored() {
        assertEquals("ok", parseDriveReturn("https://sb.example/library/drive/connect?connection=c2&result=ok")!!.result)
        assertEquals("c2", parseDriveReturn("https://sb.example/app/drive/connected?connection=c2&result=error&reason=x")!!.connectionId)
        assertNull(parseDriveReturn("soundbucket://invite/abc123"))
        assertNull(parseDriveReturn("soundbucket://drive/connected"))
        assertNull(parseDriveReturn(null))
    }

    @Test fun theConfirmCodeNeverShowsInLogs() {
        val r = DriveReturn("c1", "pending", null, "secret-code")
        assertFalse(r.toString().contains("secret-code"))
    }

    @Test fun returnsAreTakenOnce() {
        val returns = DriveReturns()
        returns.expect("c1")
        assertTrue(returns.onLink("soundbucket://drive/connected?connection=c1&result=ok"))
        assertFalse(returns.onLink("soundbucket://invite/x"))
        assertEquals("c1", returns.take()?.connectionId)
        assertNull(returns.take())
    }

    @Test fun aReturnThisAppDidNotStartIsIgnored() {
        val returns = DriveReturns()
        // Nothing expected: any app or page could have fired the link.
        assertTrue(returns.onLink("soundbucket://drive/connected?connection=c1&result=pending&confirm=x"))
        assertNull(returns.take())
        // Expected c1, the link names c2.
        returns.expect("c1")
        assertTrue(returns.onLink("soundbucket://drive/connected?connection=c2&result=ok"))
        assertNull(returns.take())
        // The right one is taken once; a replay of it afterwards is not.
        assertTrue(returns.onLink("soundbucket://drive/connected?connection=c1&result=pending&confirm=x"))
        assertEquals("c1", returns.take()?.connectionId)
        returns.onLink("soundbucket://drive/connected?connection=c1&result=pending&confirm=y")
        assertNull(returns.take())
    }

    @Test fun serviceAccountKeysAreChecked() {
        assertEquals(KeyCheck.Valid("sa@p.iam.gserviceaccount.com"), checkServiceAccountKey("""{"type":"service_account","client_email":"sa@p.iam.gserviceaccount.com"}"""))
        assertTrue(checkServiceAccountKey("not json") is KeyCheck.Invalid)
        assertTrue(checkServiceAccountKey("""{"type":"authorized_user"}""") is KeyCheck.Invalid)
        assertTrue(checkServiceAccountKey("""{"type":"service_account","client_email":"a@gmail.com"}""") is KeyCheck.Invalid)
        assertTrue(checkServiceAccountKey("x".repeat(70_000)) is KeyCheck.Invalid)
    }

    @Test fun foldersComeFromLinksOrIds() {
        assertEquals("1AbCdEfGhIjKl", parseDriveFolder("https://drive.google.com/drive/folders/1AbCdEfGhIjKl?usp=sharing"))
        assertEquals("1AbCdEfGhIjKl", parseDriveFolder("https://drive.google.com/open?id=1AbCdEfGhIjKl"))
        assertEquals("1AbCdEfGhIjKl", parseDriveFolder("1AbCdEfGhIjKl"))
        assertNull(parseDriveFolder("hello"))
    }
}

class DriveFlowTest {
    @get:Rule val tmp = TemporaryFolder()
    @get:Rule val main = EagerMainRule()
    private lateinit var t: A5Rig
    private val returns get() = t.driveReturns

    @Before fun setUp() { t = A5Rig(tmp.newFolder()) }
    @After fun tearDown() = t.shutdown()

    @Test fun confirmPostsTheCodeThenReadsTheConnection() = runBlocking {
        t.route("POST /api/drive/connections/c1/confirm", body = """{"status":"connected"}""")
        t.route("GET /api/drive/connections/c1", body = CONN)
        val c = t.drive.confirm("c1", "abc-123")
        assertEquals("connected", c.status)
        val post = t.requests("POST /api/drive/connections/c1/confirm").single()
        assertEquals("""{"code":"abc-123"}""", post.body.readUtf8())
    }

    @Test fun authorizeAsksForTheAppReturn() = runBlocking {
        t.route("POST /api/drive/connections/c1/authorize", body = """{"authUrl":"https://accounts.google.com/o/oauth2/auth?x=1"}""")
        val r = t.drive.authorize("c1")
        assertEquals(AuthorizeResult.Open("https://accounts.google.com/o/oauth2/auth?x=1"), r)
        assertTrue(t.requests("POST /api/drive/connections/c1/authorize").single().body.readUtf8().contains(""""client":"app""""))
    }

    @Test fun anOlderServerThatRejectsTheClientFieldMeansConnectFromTheWeb() = runBlocking {
        t.route("POST /api/drive/connections/c1/authorize", 400, """{"error":{"code":"invalid_request","message":"Unrecognized key"}}""")
        assertEquals(AuthorizeResult.NeedsWeb, t.drive.authorize("c1"))
    }

    @Test fun aPendingReturnIsConfirmedAndTheWizardMovesToTheFolder() = runBlocking {
        t.route("GET /api/drive/status", body = STATUS)
        t.route("POST /api/drive/connections/c1/confirm", body = """{"status":"connected"}""")
        t.route("GET /api/drive/connections/c1", body = CONN)
        returns.expect("c1")
        returns.onLink("soundbucket://drive/connected?connection=c1&result=pending&confirm=one-time")
        val vm = DriveConnectViewModel(null, t.drive, returns)
        val s = vm.state.await { it.step == WizardStep.Folder }
        assertEquals("c1", s.connection?.id)
        assertNull(returns.take()) // handled, so no other screen repeats it
        assertEquals(1, t.requests("POST /api/drive/connections/c1/confirm").size)
        assertFalse(t.seen.any { it.path!!.contains("one-time") })
    }

    @Test fun anExpiredConfirmCodeShowsTheTryAgainSentence() = runBlocking {
        t.route("GET /api/drive/status", body = STATUS)
        t.route("POST /api/drive/connections/c1/confirm", 400, """{"error":{"code":"oauth_confirm_invalid","message":"x"}}""")
        returns.expect("c1")
        returns.onLink("soundbucket://drive/connected?connection=c1&result=pending&confirm=stale")
        val vm = DriveConnectViewModel(null, t.drive, returns)
        val s = vm.state.await { it.error != null }
        assertEquals(CONFIRM_EXPIRED, s.error)
        assertNull(s.connection)
    }

    @Test fun aConfirmThatAnswersErrorShowsItsReason() = runBlocking {
        t.route("GET /api/drive/status", body = STATUS)
        t.route("POST /api/drive/connections/c1/confirm", body = """{"result":"error","reason":"no_refresh_token"}""")
        returns.expect("c1")
        returns.onLink("soundbucket://drive/connected?connection=c1&result=pending&confirm=x")
        val vm = DriveConnectViewModel(null, t.drive, returns)
        val s = vm.state.await { it.error != null }
        assertTrue(s.error!!.startsWith("Google didn't send a long-lived sign-in"))
        assertNull(s.connection)
    }

    @Test fun aDeniedReturnShowsTheReasonAndNeverCallsConfirm() = runBlocking {
        t.route("GET /api/drive/status", body = STATUS)
        t.route("GET /api/drive/connections", body = """{"connections":[]}""")
        returns.expect("c1")
        returns.onLink("soundbucket://drive/connected?connection=c1&result=denied&reason=oauth_denied")
        val vm = DriveHomeViewModel(t.drive, t.me, returns)
        val s = vm.state.await { it.error != null }
        assertEquals("You didn't allow SoundBucket to use Google Drive.", s.error)
        assertTrue(t.requests("POST /api/drive/connections/c1/confirm").isEmpty())
    }

    @Test fun authorizeExpectsTheReturnOfThatConnectionOnly() = runBlocking {
        t.route("POST /api/drive/connections/c1/authorize", body = """{"authUrl":"https://accounts.google.com/o/oauth2/auth?x=1"}""")
        t.drive.authorize("c1")
        returns.onLink("soundbucket://drive/connected?connection=c9&result=pending&confirm=x")
        assertNull(returns.take())
        t.drive.authorize("c1")
        returns.onLink("soundbucket://drive/connected?connection=c1&result=pending&confirm=x")
        assertEquals("c1", returns.take()?.connectionId)
    }

    @Test fun aResultOkLinkDoesNotSayConnectedItRereadsTheConnection() = runBlocking {
        t.route("GET /api/drive/status", body = STATUS)
        t.route("GET /api/drive/connections/c1", body = CONN.replace("\"status\":\"connected\"", "\"status\":\"pending\""))
        returns.expect("c1")
        returns.onLink("soundbucket://drive/connected?connection=c1&result=ok")
        val vm = DriveConnectViewModel(null, t.drive, returns)
        val s = vm.state.await { it.connection != null }
        assertEquals(WizardStep.Connect, s.step)
        assertNull(s.message)
        assertEquals("pending", s.connection!!.status)
        assertTrue(t.requests("POST /api/drive/connections/c1/confirm").isEmpty())
    }

    @Test fun aResultOkLinkOnTheDriveHomeOnlyReloads() = runBlocking {
        t.route("GET /api/drive/status", body = STATUS)
        t.route("GET /api/drive/connections", body = """{"connections":[]}""")
        returns.expect("c1")
        returns.onLink("soundbucket://drive/connected?connection=c1&result=ok")
        val vm = DriveHomeViewModel(t.drive, t.me, returns)
        vm.state.await { !it.loading }
        withTimeout(5_000) { while (t.requests("GET /api/drive/connections").size < 2) delay(20) }
        assertNull(vm.state.value.message)
        assertNull(returns.take())
    }

    @Test fun serviceAccountKeyConnectsInOneStep() = runBlocking {
        t.route("GET /api/drive/status", body = STATUS)
        t.route("POST /api/drive/connections", 201, CONN.replace("byo", "service_account").replace("\"saEmail\":null", "\"saEmail\":\"sa@p.iam.gserviceaccount.com\""))
        val vm = DriveConnectViewModel(null, t.drive, returns)
        vm.state.await { !it.loading }
        vm.onKeyText("""{"type":"service_account","client_email":"sa@p.iam.gserviceaccount.com","private_key":"k"}""")
        assertEquals("sa@p.iam.gserviceaccount.com", vm.state.value.keyEmail)
        vm.useKey()
        vm.state.await { it.step == WizardStep.Folder }
        val body = t.requests("POST /api/drive/connections").single().body.readUtf8()
        assertTrue(body.contains(""""mode":"service_account""""))
        assertTrue(body.contains("serviceAccountKey"))
    }
}

// ---- folder step and browser (DRIVE-SIGNIN-SPEC S3) ----

private fun statusJson(modes: String, serverScope: String?, browse: Boolean) =
    """{"enabled":true,"canConnect":true,"modes":[$modes],"serverApp":${serverScope?.let { """{"available":true,"scopeLevel":"$it"}""" } ?: "null"},"redirectUri":null,"ownedLibraries":0,"readOnly":false,"pickerAvailable":false,"browse":$browse}"""

private fun connJson(mode: String, scope: String) =
    """{"connection":{"id":"c1","mode":"$mode","label":"","scopeLevel":"$scope","status":"connected","accountEmail":"me@example.com","connectedAt":1,"lastOkAt":2,"libraries":[]}}"""

private const val ROOT_PAGE = """{"parent":{"id":"root","name":"My Drive"},"entries":[{"id":"F1aaaaaaaaaa","name":"Audiobooks","kind":"folder"},{"id":"F2bbbbbbbbbb","name":"Music","kind":"folder"}],"nextPageToken":null,"sharedDrivesAvailable":true}"""
private const val F1_PAGE = """{"parent":{"id":"F1aaaaaaaaaa","name":"Audiobooks"},"entries":[{"id":"F3cccccccccc","name":"Classics","kind":"folder"}],"nextPageToken":"tok-2","sharedDrivesAvailable":true}"""
private const val F1_PAGE_2 = """{"parent":{"id":"F1aaaaaaaaaa","name":"Audiobooks"},"entries":[{"id":"F4dddddddddd","name":"Sci-fi","kind":"folder"}],"nextPageToken":null,"sharedDrivesAvailable":true}"""
private const val CHECK = """{"name":"Audiobooks","driveType":"my","writable":true,"writeBlockedReason":null}"""
private const val CREATED = """{"library":{"id":"L1","name":"Audiobooks","kind":"book"}}"""

class FolderStepLogicTest {
    @Test fun onlyTheServerAppAtFileScopeSkipsTheFolder() {
        assertTrue(serverFileScope("server", "file"))
        assertFalse(serverFileScope("server", "write"))
        assertFalse(serverFileScope("server", "read"))
        assertFalse(serverFileScope("byo", "file"))
        assertFalse(serverFileScope("service_account", "read"))
    }

    @Test fun theConnectionsOwnScopeWinsOverTheServerApps() {
        assertEquals("write", folderScope("write", "file"))
        assertEquals("file", folderScope(null, "file"))
        // Production today: a server connection at full scope while the status still says file must ask for a folder.
        val s = DriveConnectUiState(
            step = WizardStep.Folder, loading = false,
            status = DriveStatus(true, true, listOf("server"), DriveServerApp(true, "file"), browse = true),
            connection = DriveConnection("c1", "server", scopeLevel = "write", status = "connected"),
        )
        assertTrue(s.needsFolder)
        assertTrue(s.canBrowse)
        assertTrue(s.showBrowser)
        assertFalse(s.copy(connection = s.connection!!.copy(scopeLevel = "file")).needsFolder)
    }

    @Test fun theBrowserNeedsTheServersBrowseFlag() {
        assertFalse(browserAvailable(false, "byo", "read"))
        assertFalse(browserAvailable(null, "byo", "read"))
        assertTrue(browserAvailable(true, "byo", "read"))
        assertTrue(browserAvailable(true, "service_account", "read"))
        assertFalse(browserAvailable(true, "server", "file"))
        assertTrue(browserAvailable(true, "server", "write"))
    }

    @Test fun breadcrumbPushPopAndUse() {
        val root = rootCrumb(BrowseTab.My, "byo")
        assertEquals(Crumb("root", "My Drive"), root)
        assertEquals(Crumb("root", "Shared with this account"), rootCrumb(BrowseTab.My, "service_account"))
        assertEquals(Crumb("shared", "Shared drives"), rootCrumb(BrowseTab.Shared, "service_account"))
        val a = pushCrumb(listOf(root), Crumb("A", "Audio"))
        val b = pushCrumb(a, Crumb("B", "Books"))
        assertEquals(listOf("root", "A", "B"), b.map { it.id })
        assertEquals(b, pushCrumb(b, Crumb("B", "Books"))) // opening the folder already at the end changes nothing
        assertEquals(listOf("root", "A"), popToCrumb(b, 1).map { it.id })
        assertEquals(b, popToCrumb(b, 7))
        assertEquals(b, popToCrumb(b, -1))
        assertFalse(canUseFolder(listOf(root)))
        assertFalse(canUseFolder(listOf(rootCrumb(BrowseTab.Shared, null))))
        assertTrue(canUseFolder(a))
    }

    @Test fun emptyLevelsSayWhatToDo() {
        val atRoot = FolderBrowserState.start("c1", "byo").copy(loaded = true)
        assertEquals("No folders here.", emptyFolderText(atRoot))
        assertEquals("There are no Shared drives to show.", emptyFolderText(atRoot.copy(tab = BrowseTab.Shared, crumbs = listOf(rootCrumb(BrowseTab.Shared, "byo")))))
        assertEquals(
            "No folders here. Use this folder if your audio files are directly inside it.",
            emptyFolderText(atRoot.copy(crumbs = atRoot.crumbs + Crumb("A", "Audio"))),
        )
    }

    @Test fun folderInvalidUsesTheServersSentence() {
        assertEquals("Choose a folder.", ApiException(400, "drive_folder_invalid", "Choose a folder.").managementMessage())
        assertEquals(
            "That folder was not found, or this connection cannot see it.",
            ApiException(400, "drive_folder_invalid", "That folder was not found, or this connection cannot see it.").managementMessage(),
        )
        // No message in the body: the old link wording.
        assertEquals("That doesn't look like a Google Drive folder link.", ApiException(400, "drive_folder_invalid", "http 400").managementMessage())
        assertTrue(ApiException(409, "drive_browse_unavailable", "x").managementMessage().contains("can't show your folders"))
        assertEquals("This connection needs to be reconnected.", ApiException(409, "drive_needs_reconnect", "Reconnect Google Drive.").managementMessage())
    }
}

class FolderStepFlowTest {
    @get:Rule val tmp = TemporaryFolder()
    @get:Rule val main = EagerMainRule()
    private lateinit var t: A5Rig

    @Before fun setUp() { t = A5Rig(tmp.newFolder()) }
    @After fun tearDown() = t.shutdown()

    @Test fun theRepositoryAsksForOnePageOfFolders() = runBlocking {
        t.route("GET /api/drive/connections/c1/folders", body = F1_PAGE)
        val page = t.drive.folders("c1", "F1aaaaaaaaaa", "tok 1")
        assertEquals("Audiobooks", page.parent?.name)
        assertEquals(listOf("F3cccccccccc"), page.entries.map { it.id })
        assertEquals("tok-2", page.nextPageToken)
        val path = t.requests("GET /api/drive/connections/c1/folders").single().path!!
        assertEquals("/api/drive/connections/c1/folders?parent=F1aaaaaaaaaa&pageToken=tok%201", path)
        t.drive.folders("c1", "shared")
        assertEquals("/api/drive/connections/c1/folders?parent=shared", t.requests("GET /api/drive/connections/c1/folders").last().path)
    }

    @Test fun serverAppAtFullScopeBrowsesAndSendsTheFolder() = runBlocking {
        t.route("GET /api/drive/status", body = statusJson("\"server\"", "write", browse = true))
        t.route("GET /api/drive/connections/c1", body = connJson("server", "write"))
        t.route("GET /api/drive/connections/c1/folders?parent=root", body = ROOT_PAGE)
        t.route("GET /api/drive/connections/c1/folders?parent=F1aaaaaaaaaa", body = F1_PAGE)
        t.route("GET /api/drive/connections/c1/folders?parent=F1aaaaaaaaaa&pageToken=tok-2", body = F1_PAGE_2)
        t.route("POST /api/drive/folders/check", body = CHECK)
        t.route("POST /api/libraries", 201, CREATED)
        t.route("POST /api/libraries/L1/scan", body = """{"alreadyRunning":false}""")
        val vm = DriveConnectViewModel("c1", t.drive, t.driveReturns)
        // The browser opens by itself at My Drive.
        var s = vm.state.await { it.browser?.loaded == true }
        assertEquals(WizardStep.Folder, s.step)
        assertTrue(s.needsFolder)
        assertEquals(listOf("Audiobooks", "Music"), s.browser!!.entries.map { it.name })
        assertFalse(s.browser!!.usable)

        vm.browseOpen(s.browser!!.entries.first())
        s = vm.state.await { it.browser?.loaded == true && it.browser!!.current.id == "F1aaaaaaaaaa" }
        assertEquals(listOf("My Drive", "Audiobooks"), s.browser!!.crumbs.map { it.name })
        assertEquals("tok-2", s.browser!!.nextPageToken)
        vm.browseMore()
        s = vm.state.await { it.browser?.entries?.size == 2 && !it.browser!!.loadingMore }
        assertEquals(listOf("Classics", "Sci-fi"), s.browser!!.entries.map { it.name })
        assertNull(s.browser!!.nextPageToken)

        vm.useBrowsedFolder()
        s = vm.state.await { it.folderCheck != null }
        assertEquals("F1aaaaaaaaaa", s.chosenFolder)
        assertEquals("Audiobooks", s.libraryName)
        assertTrue(t.requests("POST /api/drive/folders/check").single().body.readUtf8().contains(""""folder":"F1aaaaaaaaaa""""))
        vm.setKind("book")
        vm.createLibrary()
        vm.state.await { it.step == WizardStep.Done }
        val body = t.requests("POST /api/libraries").single().body.readUtf8()
        assertTrue(body, body.contains(""""connectionId":"c1""""))
        assertTrue(body, body.contains(""""folder":"F1aaaaaaaaaa""""))
        assertTrue(body, body.contains(""""kind":"book""""))
    }

    @Test fun theSermonsChoiceCreatesAKindSermonLibrary() = runBlocking {
        t.route("GET /api/drive/status", body = statusJson("\"server\"", "file", browse = true))
        t.route("GET /api/drive/connections/c1", body = connJson("server", "file"))
        t.route("POST /api/libraries", 201, CREATED)
        t.route("POST /api/libraries/L1/scan", body = """{"alreadyRunning":false}""")
        val vm = DriveConnectViewModel("c1", t.drive, t.driveReturns)
        vm.state.await { it.step == WizardStep.Folder }
        vm.setLibraryName("Messages")
        vm.setKind("sermon")
        vm.createLibrary()
        vm.state.await { it.step == WizardStep.Done }
        val body = t.requests("POST /api/libraries").single().body.readUtf8()
        assertTrue(body, body.contains(""""kind":"sermon""""))
    }

    @Test fun serverAppAtFileScopeSendsNoFolderAndNeverBrowses() = runBlocking {
        t.route("GET /api/drive/status", body = statusJson("\"server\"", "file", browse = true))
        t.route("GET /api/drive/connections/c1", body = connJson("server", "file"))
        t.route("POST /api/libraries", 201, CREATED)
        t.route("POST /api/libraries/L1/scan", body = """{"alreadyRunning":false}""")
        val vm = DriveConnectViewModel("c1", t.drive, t.driveReturns)
        val s = vm.state.await { it.step == WizardStep.Folder }
        assertFalse(s.needsFolder)
        assertFalse(s.showBrowser)
        assertNull(s.browser)
        vm.setLibraryName("Mine")
        vm.createLibrary()
        vm.state.await { it.step == WizardStep.Done }
        val body = t.requests("POST /api/libraries").single().body.readUtf8()
        assertFalse(body, body.contains("folder"))
        assertTrue(t.requests("GET /api/drive/connections/c1/folders").isEmpty())
    }

    @Test fun withoutBrowseTheLinkFieldIsTheOnlyWay() = runBlocking {
        t.route("GET /api/drive/status", body = statusJson("\"byo\"", null, browse = false))
        t.route("GET /api/drive/connections/c1", body = connJson("byo", "read"))
        t.route("POST /api/drive/folders/check", body = CHECK)
        t.route("POST /api/libraries", 201, CREATED)
        t.route("POST /api/libraries/L1/scan", body = """{"alreadyRunning":false}""")
        val vm = DriveConnectViewModel("c1", t.drive, t.driveReturns)
        var s = vm.state.await { it.step == WizardStep.Folder }
        assertTrue(s.needsFolder)
        assertFalse(s.canBrowse)
        assertFalse(s.showBrowser)
        vm.setFolder("https://drive.google.com/drive/folders/F2bbbbbbbbbb?usp=sharing")
        vm.checkFolder()
        s = vm.state.await { it.folderCheck != null }
        vm.createLibrary()
        vm.state.await { it.step == WizardStep.Done }
        assertTrue(t.requests("POST /api/libraries").single().body.readUtf8().contains(""""folder":"F2bbbbbbbbbb""""))
        assertTrue(t.requests("GET /api/drive/connections/c1/folders").isEmpty())
    }

    @Test fun backGoesUpAFolderThenLeavesTheBrowser() = runBlocking {
        t.route("GET /api/drive/status", body = statusJson("\"byo\"", null, browse = true))
        t.route("GET /api/drive/connections/c1", body = connJson("byo", "write"))
        t.route("GET /api/drive/connections/c1/folders?parent=root", body = ROOT_PAGE)
        t.route("GET /api/drive/connections/c1/folders?parent=F1aaaaaaaaaa", body = F1_PAGE)
        val vm = DriveConnectViewModel("c1", t.drive, t.driveReturns)
        var s = vm.state.await { it.browser?.loaded == true }
        vm.browseOpen(s.browser!!.entries.first())
        vm.state.await { it.browser?.loaded == true && it.browser!!.crumbs.size == 2 }
        assertTrue(vm.browseUp())
        s = vm.state.await { it.browser?.loaded == true && it.browser!!.crumbs.size == 1 }
        assertEquals("root", s.browser!!.current.id)
        assertFalse(vm.browseUp())
        // Paste a link instead hides the browser; back then leaves the step as before.
        vm.togglePaste()
        assertFalse(vm.state.value.showBrowser)
        assertFalse(vm.browseUp())
    }

    @Test fun aSharedDrivesListCannotBeUsedAndABrowseErrorIsShown() = runBlocking {
        t.route("GET /api/drive/status", body = statusJson("\"byo\"", null, browse = true))
        t.route("GET /api/drive/connections/c1", body = connJson("byo", "read"))
        t.route("GET /api/drive/connections/c1/folders?parent=root", body = ROOT_PAGE)
        t.route("GET /api/drive/connections/c1/folders?parent=shared", 400, """{"error":{"code":"drive_folder_invalid","message":"That folder was not found, or this connection cannot see it."}}""")
        val vm = DriveConnectViewModel("c1", t.drive, t.driveReturns)
        vm.state.await { it.browser?.loaded == true }
        vm.browseTab(BrowseTab.Shared)
        val s = vm.state.await { it.browser?.error != null }
        assertEquals("That folder was not found, or this connection cannot see it.", s.browser!!.error)
        assertFalse(s.browser!!.usable)
        vm.useBrowsedFolder() // at the Shared drives list: nothing happens
        assertTrue(t.requests("POST /api/drive/folders/check").isEmpty())
    }
}
