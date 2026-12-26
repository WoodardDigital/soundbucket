package com.woodarddigital.soundbucket.a5

import com.woodarddigital.soundbucket.account.AccountViewModel
import com.woodarddigital.soundbucket.account.TotpSheet
import com.woodarddigital.soundbucket.admin.AdminTab
import com.woodarddigital.soundbucket.admin.AdminViewModel
import com.woodarddigital.soundbucket.books.FakeNetwork
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.network.managementMessage
import com.woodarddigital.soundbucket.core.model.UploadsAvailability
import com.woodarddigital.soundbucket.requests.AdminRequestsViewModel
import com.woodarddigital.soundbucket.requests.MyRequestsViewModel
import com.woodarddigital.soundbucket.requests.NewRequestViewModel
import com.woodarddigital.soundbucket.requests.QueueTab
import com.woodarddigital.soundbucket.upload.UploadViewModel
import com.woodarddigital.soundbucket.core.upload.PickedFile
import com.woodarddigital.soundbucket.core.upload.UploadManager
import com.woodarddigital.soundbucket.core.upload.UploadManifest
import com.woodarddigital.soundbucket.core.upload.UploadManifestStore
import com.woodarddigital.soundbucket.core.upload.UploadScheduler
import com.woodarddigital.soundbucket.core.upload.UploadSource
import com.woodarddigital.soundbucket.core.upload.UploadTracker
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout
import okhttp3.RequestBody
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

private const val ADMIN_USER = """{"id":"u2","username":"bob","displayName":"Bob","adminLabel":null,"isAdmin":false,"disabled":false,"totpEnabled":false,"createdAt":1}"""
private const val LIB = """{"id":"l1","name":"Classics","kind":"book","prefix":"books/"}"""

class AdminViewModelTest {
    @get:Rule val tmp = TemporaryFolder()
    @get:Rule val main = EagerMainRule()
    private lateinit var t: A5Rig

    @After fun tearDown() = t.shutdown()

    private fun routes() {
        t.route("GET /api/admin/users", body = """{"users":[$ADMIN_USER]}""")
        t.route("GET /api/admin/libraries", body = """{"libraries":[$LIB]}""")
        t.route("GET /api/admin/invites", body = """{"invites":[]}""")
        t.route("GET /api/admin/libraries/l1/grants", body = """{"grants":[]}""")
        t.route("GET /api/libraries", body = """{"libraries":[{"id":"l1","name":"Classics","kind":"book","itemCount":3}]}""")
        t.route("GET /api/admin/uploads", body = """{"readOnly":false,"enabled":true,"lifecycle":"none","uploads":[]}""")
        t.route("GET /api/admin/lidarr", 404, """{"error":{"code":"not_found","message":"x"}}""")
    }

    @Test fun aMemberIsGatedOutAndNothingAdminIsRequested() = runBlocking {
        t = A5Rig(tmp.newFolder(), com.woodarddigital.soundbucket.music.FakeMeRepository(A5Rig.member()))
        routes()
        val vm = AdminViewModel(t.admin, t.me)
        assertTrue(vm.state.await { it.forbidden }.forbidden)
        assertTrue(t.seen.none { it.path!!.startsWith("/api/admin") })
    }

    @Test fun anAdminLoadsEverythingAndTheRequestsTabStaysHiddenWhenUnmounted() = runBlocking {
        t = A5Rig(tmp.newFolder())
        routes()
        val vm = AdminViewModel(t.admin, t.me)
        val s = vm.state.await { it.overview != null }
        assertEquals(listOf("bob"), s.overview!!.users.map { it.username })
        assertEquals(3, s.overview!!.libraryStats["l1"]?.itemCount)
        assertFalse(s.requestsEnabled)
        assertFalse(AdminTab.Requests in s.tabs)
    }

    @Test fun updatingAUserSendsNullsToClearAndMergesTheAnswer() = runBlocking {
        t = A5Rig(tmp.newFolder())
        routes()
        t.route("PATCH /api/admin/users/u2", body = """{"user":${ADMIN_USER.replace("\"adminLabel\":null", "\"adminLabel\":\"Cousin\"")}}""")
        val vm = AdminViewModel(t.admin, t.me)
        vm.state.await { it.overview != null }
        vm.updateUser("u2", mapOf("adminLabel" to "Cousin", "maxDriveLibraries" to null), "Saved.")
        val s = vm.state.await { it.message == "Saved." }
        assertEquals("Cousin", s.overview!!.users.single().adminLabel)
        assertEquals("""{"adminLabel":"Cousin","maxDriveLibraries":null}""", t.requests("PATCH /api/admin/users/u2").single().body.readUtf8())
    }

    @Test fun aResetLinkWithoutAPublicUrlIsBuiltFromTheServerAndCode() = runBlocking {
        t = A5Rig(tmp.newFolder())
        routes()
        t.route("POST /api/admin/users/u2/password-reset", body = """{"code":"tok123","expiresAt":9}""")
        val vm = AdminViewModel(t.admin, t.me)
        vm.state.await { it.overview != null }
        vm.resetPassword("u2")
        val link = vm.state.await { it.link != null }.link!!
        assertTrue(link.link.url, link.link.url.endsWith("/reset/tok123"))
        assertTrue(link.link.url.startsWith("http"))
    }

    @Test fun renamingALibrarySendsOnlyTheName() = runBlocking {
        t = A5Rig(tmp.newFolder())
        routes()
        t.route("PATCH /api/admin/libraries/l1", body = """{"library":{"id":"l1","name":"Fiction","kind":"book","prefix":"books/"}}""")
        val vm = AdminViewModel(t.admin, t.me)
        vm.state.await { it.overview != null }
        vm.renameLibrary("l1", " Fiction ") {}
        vm.state.await { it.message == "Renamed." }
        assertEquals("""{"name":"Fiction"}""", t.requests("PATCH /api/admin/libraries/l1").single().body.readUtf8())
    }

    @Test fun creatingALibrarySendsTheChosenKind() = runBlocking {
        t = A5Rig(tmp.newFolder())
        routes()
        t.route("POST /api/admin/libraries", 201, """{"library":{"id":"l2","name":"Messages","kind":"sermon","prefix":"s/"},"warnings":[]}""")
        val vm = AdminViewModel(t.admin, t.me)
        vm.state.await { it.overview != null }
        vm.createLibrary("Messages", "sermon", "s/") {}
        vm.state.await { it.message == "Library created." }
        val body = t.requests("POST /api/admin/libraries").single().body.readUtf8()
        assertTrue(body, body.contains(""""kind":"sermon""""))
    }

    @Test fun aFullRescanSendsFullTrueAndANormalOneDoesNot() = runBlocking {
        t = A5Rig(tmp.newFolder())
        routes()
        t.route("POST /api/libraries/l1/scan", 202, """{"run":{"id":"r1","status":"running"},"alreadyRunning":false}""")
        val vm = AdminViewModel(t.admin, t.me)
        vm.state.await { it.overview != null }
        vm.rescan("l1")
        vm.state.await { it.message == "Scan started." }
        vm.rescan("l1", true)
        vm.state.await { it.message == "Full rescan started." }
        val bodies = t.requests("POST /api/libraries/l1/scan").map { it.body.readUtf8() }
        assertEquals(2, bodies.size)
        assertTrue(bodies[0], !bodies[0].contains("full"))
        assertTrue(bodies[1], bodies[1].contains(""""full":true"""))
    }

    @Test fun aFailedRescanShowsOnTheScreenAndLeavesNoDialogError() = runBlocking {
        t = A5Rig(tmp.newFolder())
        routes()
        t.route("POST /api/libraries/l1/scan", 429, """{"error":{"code":"rate_limited","message":"Too many scans"}}""")
        val vm = AdminViewModel(t.admin, t.me)
        vm.state.await { it.overview != null }
        vm.rescan("l1", true)
        val s = vm.state.await { it.message != null }
        assertTrue(s.message!!, s.message!!.isNotBlank())
        assertEquals(null, s.dialogError)
    }

    @Test fun aFullRescanWhileAScanRunsSaysToStartItAgain() = runBlocking {
        t = A5Rig(tmp.newFolder())
        routes()
        t.route("POST /api/libraries/l1/scan", 202, """{"run":{"id":"r1","status":"running"},"alreadyRunning":true}""")
        val vm = AdminViewModel(t.admin, t.me)
        vm.state.await { it.overview != null }
        vm.rescan("l1", true)
        vm.state.await { it.message == "A scan is already running. Start the full rescan again once it finishes." }
        Unit
    }

    @Test fun kindImmutableReadsAsASentence() {
        t = A5Rig(tmp.newFolder())
        val msg = com.woodarddigital.soundbucket.core.network.ApiException(400, "kind_immutable", "x").managementMessage()
        assertTrue(msg, msg.contains("can't be changed"))
    }

    @Test fun removingALibraryNeedsTheRemovalInfoFirstAndUsesTheAdminDelete() = runBlocking {
        t = A5Rig(tmp.newFolder())
        routes()
        t.route("GET /api/libraries/l1/removal", body = """{"library":{"id":"l1","name":"Classics","kind":"book","owned":false},"purge":{"available":true,"objects":4,"bytes":100,"skipped":0,"uploadsActive":0},"state":null,"warnings":[]}""")
        t.route("DELETE /api/admin/libraries/l1", body = """{"ok":true}""")
        val vm = AdminViewModel(t.admin, t.me)
        vm.state.await { it.overview != null }
        vm.openRemoval("l1", "Classics")
        val ui = vm.state.await { it.removal?.removal != null }.removal!!
        assertEquals(4L, ui.removal!!.purge.objects)
        vm.removeLibrary()
        vm.state.await { it.removal == null && it.message == "Removed from SoundBucket." }
        assertEquals(1, t.requests("DELETE /api/admin/libraries/l1").size)
    }

    @Test fun purgeFollowsTheJobUntilItIsDone() = runBlocking {
        t = A5Rig(tmp.newFolder())
        routes()
        t.route("GET /api/libraries/l1/removal", body = """{"library":{"id":"l1","name":"Classics","owned":false},"purge":{"available":true,"objects":4,"bytes":100},"warnings":[]}""")
        t.route("POST /api/libraries/l1/purge", 202, """{"purge":{"jobId":"j1","libraryId":"l1","libraryName":"Classics","state":"running","total":{"objects":4,"bytes":100},"deleted":{"objects":0,"bytes":0},"remaining":{"objects":4,"bytes":100}}}""")
        t.route("GET /api/library-purges/j1", body = """{"purge":{"jobId":"j1","libraryId":"l1","libraryName":"Classics","state":"done","total":{"objects":4,"bytes":100},"deleted":{"objects":4,"bytes":100},"remaining":{"objects":0,"bytes":0}}}""")
        val vm = AdminViewModel(t.admin, t.me)
        vm.state.await { it.overview != null }
        vm.openRemoval("l1", "Classics")
        vm.state.await { it.removal?.removal != null }
        vm.setRemovalVisible(true)
        vm.purgeLibrary()
        vm.state.await { it.message == "Library and files deleted." }
        assertEquals(1, t.requests("GET /api/library-purges/j1").size)
    }

    @Test fun purgePollingPausesWhileTheSheetIsHiddenOrTheAppIsInTheBackground() = runBlocking {
        t = A5Rig(tmp.newFolder())
        routes()
        val running = """{"purge":{"jobId":"j1","libraryId":"l1","libraryName":"Classics","state":"running","total":{"objects":4,"bytes":100},"deleted":{"objects":1,"bytes":25},"remaining":{"objects":3,"bytes":75}}}"""
        t.route("GET /api/libraries/l1/removal", body = """{"library":{"id":"l1","name":"Classics","owned":false},"purge":{"available":true,"objects":4,"bytes":100},"warnings":[]}""")
        t.route("POST /api/libraries/l1/purge", 202, running)
        t.route("GET /api/library-purges/j1", body = running)
        val vm = AdminViewModel(t.admin, t.me)
        vm.state.await { it.overview != null }
        vm.openRemoval("l1", "Classics")
        vm.state.await { it.removal?.removal != null }
        // Not on screen (or the app is stopped): the purge starts, but nobody polls it.
        vm.purgeLibrary()
        vm.state.await { it.removal?.progress != null }
        Thread.sleep(1_500)
        assertEquals(0, t.requests("GET /api/library-purges/j1").size)
        // Shown: it polls.
        vm.setRemovalVisible(true)
        withTimeout(5_000) { while (t.requests("GET /api/library-purges/j1").isEmpty()) delay(50) }
        // Hidden again: the polls stop.
        vm.setRemovalVisible(false)
        Thread.sleep(300)
        val seen = t.requests("GET /api/library-purges/j1").size
        Thread.sleep(2_500)
        assertEquals(seen, t.requests("GET /api/library-purges/j1").size)
        vm.closeRemoval()
    }
}

class AccountViewModelTest {
    @get:Rule val tmp = TemporaryFolder()
    @get:Rule val main = EagerMainRule()
    private lateinit var t: A5Rig

    @Before fun setUp() {
        t = A5Rig(tmp.newFolder(), com.woodarddigital.soundbucket.music.FakeMeRepository(A5Rig.member()))
        t.route("GET /api/me/sessions", body = """{"sessions":[{"id":"s1","kind":"device","deviceName":"Pixel 9 (Android)","lastSeenAt":1,"current":true},{"id":"s2","kind":"web","userAgent":"Firefox","lastSeenAt":1,"current":false}]}""")
    }

    @After fun tearDown() = t.shutdown()

    private fun vm(online: Boolean = true) = AccountViewModel(t.account, t.rig.auth, t.me, FakeNetwork(online))

    @Test fun preferencesSendOnlyTheChangedKeysAndClearsWithNull() = runBlocking {
        t.route("PATCH /api/me/preferences", body = """{"preferences":{"theme":"classic"}}""")
        val vm = vm()
        vm.state.await { it.sessions != null }
        vm.setPreferences("theme" to "classic", "booksLibrary" to null)
        vm.state.await { it.message == "Saved." }
        assertEquals("""{"theme":"classic","booksLibrary":null}""", t.requests("PATCH /api/me/preferences").single().body.readUtf8())
    }

    @Test fun mismatchedPasswordsNeverReachTheServer() = runBlocking {
        val vm = vm()
        vm.changePassword("old-password-1", "new-password-123", "different")
        assertEquals("The new passwords don't match.", vm.state.await { it.error != null }.error)
        assertTrue(t.requests("POST /api/me/password").isEmpty())
    }

    @Test fun changingThePasswordSaysOtherDevicesWereSignedOut() = runBlocking {
        t.route("POST /api/me/password", body = """{"ok":true}""")
        val vm = vm()
        vm.changePassword("old-password-1", "new-password-123", "new-password-123")
        val s = vm.state.await { it.message != null }
        assertEquals("Password updated. Your other devices and connected apps have been signed out.", s.message)
        assertEquals("""{"currentPassword":"old-password-1","newPassword":"new-password-123"}""", t.requests("POST /api/me/password").single().body.readUtf8())
    }

    @Test fun aWrongCurrentPasswordIsSaidPlainly() = runBlocking {
        t.route("POST /api/me/password", 401, """{"error":{"code":"invalid_credentials","message":"x"}}""")
        val vm = vm()
        vm.changePassword("bad", "new-password-123", "new-password-123")
        assertEquals("Wrong password", vm.state.await { it.error != null }.error)
    }

    @Test fun offlineBlocksWritesWithAMessage() = runBlocking {
        val vm = vm(online = false)
        vm.setPreferences("musicAutoplay" to false)
        assertEquals("You're offline. Account changes need a connection.", vm.state.await { it.error != null }.error)
        assertTrue(t.requests("PATCH /api/me/preferences").isEmpty())
    }

    @Test fun serverRequiredTwoFactorCannotBeTurnedOff() = runBlocking {
        t.route("POST /api/me/totp/disable", 403, """{"error":{"code":"totp_required","message":"x"}}""")
        val vm = vm()
        vm.disableTotp("pw", "123456")
        val s = vm.state.await { it.totpRequired }
        assertEquals("Your server requires two-factor, so it can't be turned off.", s.error)
    }

    @Test fun recoveryCodesAreShownOnceAfterRegenerating() = runBlocking {
        t.route("POST /api/me/recovery-codes", body = """{"recoveryCodes":["a-1","b-2"]}""")
        val vm = vm()
        vm.regenerateCodes("pw", "123456")
        val sheet = vm.state.await { it.sheet is TotpSheet.Codes }.sheet as TotpSheet.Codes
        assertEquals(listOf("a-1", "b-2"), sheet.codes)
    }

    @Test fun revokingASessionRemovesItFromTheList() = runBlocking {
        t.route("DELETE /api/me/sessions/s2", body = """{"ok":true}""")
        val vm = vm()
        vm.state.await { it.sessions?.size == 2 }
        vm.revokeSession("s2")
        val s = vm.state.await { it.sessions?.size == 1 }
        assertEquals("s1", s.sessions!!.single().id)
        assertTrue(s.sessions!!.single().current)
    }
}

class RequestsViewModelTest {
    @get:Rule val tmp = TemporaryFolder()
    @get:Rule val main = EagerMainRule()
    private lateinit var t: A5Rig

    @Before fun setUp() { t = A5Rig(tmp.newFolder()) }
    @After fun tearDown() = t.shutdown()

    private val config = """{"enabled":true,"canRequest":true,"mode":"approval","remainingToday":3,"maxOpen":5,"canApprove":true}"""
    private fun view(id: String, status: String, extra: String = "") =
        """{"id":"$id","mbid":"m$id","title":"T$id","artist":"A","year":2020,"type":"Album","cover":null,"status":"$status","itemId":null,"reason":null,"mine":true,"createdAt":$id,"updatedAt":1,"sentAt":null,"availableAt":null$extra}"""

    private fun badgeVm(requests: Boolean) = com.woodarddigital.soundbucket.requests.RequestsBadgeViewModel(
        com.woodarddigital.soundbucket.music.FakeMeRepository(MeSnapshot(user = A5Rig.user(false), requestsAvailable = requests)),
        t.requests,
    )

    @Test fun theReadyBadgeCountsRequestsThatBecameReadySinceMyRequestsWasOpened() = runBlocking {
        val ready = view("1", "available").replace(""""availableAt":null""", """"availableAt":5""")
        t.route("GET /api/requests", body = """{"requests":[$ready],"nextCursor":null}""")
        t.route("GET /api/requests/config", body = config)
        val vm = badgeVm(requests = true)
        vm.refresh()
        assertEquals(1, vm.badge.await { it?.ready == 1 }!!.ready)
        assertEquals("available", t.requests("GET /api/requests").last().requestUrl!!.queryParameter("status"))
        assertEquals("1", t.requests("GET /api/requests").last().requestUrl!!.queryParameter("mine"))

        // Opening My requests marks them seen, so the next look counts none.
        MyRequestsViewModel(t.requests).state.await { !it.loading && it.rows.isNotEmpty() }
        vm.refresh()
        assertEquals(0, vm.badge.await { it?.ready == 0 }!!.ready)
    }

    @Test fun noRequestsEntryWhenRequestsAreOffForTheAccount() = runBlocking {
        val vm = badgeVm(requests = false)
        vm.refresh()
        assertNull(vm.badge.await { true })
        assertTrue(t.requests("GET /api/requests").isEmpty())
    }

    @Test fun requestsAreOffWhenTheRoutesAre404() = runBlocking {
        t.route("GET /api/requests/config", 404, """{"error":{"code":"not_found","message":"x"}}""")
        val s = MyRequestsViewModel(t.requests).state.await { !it.loading }
        assertTrue(s.unavailable)
        assertTrue(t.requests("GET /api/requests").isEmpty())
    }

    @Test fun myRequestsListsTheCallersAndCancelUpdatesTheRow() = runBlocking {
        t.route("GET /api/requests/config", body = config)
        t.route("GET /api/requests?mine=1&limit=50", body = """{"requests":[${view("2", "pending_approval")}],"nextCursor":null}""")
        t.route("POST /api/requests/2/cancel", body = """{"request":${view("2", "cancelled")}}""")
        val vm = MyRequestsViewModel(t.requests)
        vm.state.await { it.rows.size == 1 }
        vm.cancel("2")
        val s = vm.state.await { it.message == "Request cancelled" }
        assertEquals("cancelled", s.rows.single().status)
    }

    @Test fun deleteRemovesTheRowFromMyRequests() = runBlocking {
        t.route("GET /api/requests/config", body = config)
        t.route("GET /api/requests?mine=1&limit=50", body = """{"requests":[${view("2", "available")},${view("3", "rejected")}],"nextCursor":null}""")
        t.route("DELETE /api/requests/2", 204, "")
        val vm = MyRequestsViewModel(t.requests)
        vm.state.await { it.rows.size == 2 }
        vm.delete("2")
        val s = vm.state.await { it.message == "Request deleted" }
        assertEquals(listOf("3"), s.rows.map { it.id })
        assertEquals(1, t.requests("DELETE /api/requests/2").size)
    }

    @Test fun aRefusedDeleteKeepsTheRowAndSaysWhy() = runBlocking {
        t.route("GET /api/requests/config", body = config)
        t.route("GET /api/requests?mine=1&limit=50", body = """{"requests":[${view("2", "available")}],"nextCursor":null}""")
        t.route("DELETE /api/requests/2", 404, """{"error":{"code":"request_not_found","message":"x"}}""")
        val vm = MyRequestsViewModel(t.requests)
        vm.state.await { it.rows.size == 1 }
        vm.delete("2")
        val s = vm.state.await { it.message != null }
        assertEquals("That request is already gone.", s.message)
        assertEquals(1, s.rows.size)
    }

    @Test fun theQueueDeletesAnyStatus() = runBlocking {
        t.route("GET /api/requests/config", body = config)
        t.route("GET /api/requests?status=pending_approval&limit=50", body = """{"requests":[${view("1", "pending_approval")}],"nextCursor":null}""")
        t.route("DELETE /api/requests/1", 204, "")
        val vm = AdminRequestsViewModel(t.requests)
        vm.state.await { it.rows.size == 1 }
        vm.delete("1")
        val s = vm.state.await { it.message == "Request deleted" }
        assertTrue(s.rows.isEmpty())
    }

    @Test fun searchThenRequestJoinsAnExistingOpenRequest() = runBlocking {
        t.route("GET /api/requests/config", body = config)
        t.route("GET /api/requests/search?q=abbey", body = """{"results":[{"mbid":"mb1","title":"Abbey Road","artist":"The Beatles","year":1969,"type":"Album","secondaryTypes":[],"cover":null,"inLibrary":null,"request":null}]}""")
        t.route("POST /api/requests", body = """{"request":${view("9", "sent")},"joined":true}""")
        val vm = NewRequestViewModel("", t.requests, FakeNetwork(true), 0L)
        vm.state.await { it.configKnown }
        vm.setQuery("abbey")
        val found = vm.state.await { it.results != null }
        assertEquals("Abbey Road", found.results!!.single().title)
        assertTrue(found.needsApproval)
        vm.ask(found.results!!.single())
        vm.confirm()
        val s = vm.state.await { it.message != null }
        assertEquals("Someone already asked for this. You'll see it here too.", s.message)
        assertEquals("""{"mbid":"mb1"}""", t.requests("POST /api/requests").single().body.readUtf8())
        assertEquals("sent", s.results!!.single().request?.status)
    }

    @Test fun searchOfflineSaysSo() = runBlocking {
        t.route("GET /api/requests/config", body = config)
        val vm = NewRequestViewModel("", t.requests, FakeNetwork(false), 0L)
        vm.setQuery("abbey")
        assertTrue(vm.state.await { it.offline }.offline)
        assertTrue(t.requests("GET /api/requests/search?q=abbey").isEmpty())
    }

    @Test fun theQueueLoadsEachStatusOfATabAndApproveReloads() = runBlocking {
        t.route("GET /api/requests/config", body = config)
        t.route("GET /api/requests?status=pending_approval&limit=50", body = """{"requests":[${view("1", "pending_approval", ""","requester":{"id":"u","username":"bob"}""")}],"nextCursor":null}""")
        t.route("POST /api/requests/1/approve", body = """{"request":${view("1", "sent")}}""")
        val vm = AdminRequestsViewModel(t.requests)
        val s = vm.state.await { it.rows.size == 1 }
        assertEquals(QueueTab.Waiting, s.tab)
        assertEquals("bob", s.rows.single().requester?.username)
        vm.approve("1")
        vm.state.await { it.message == "Approved" }
        assertEquals(1, t.requests("POST /api/requests/1/approve").size)
    }

    @Test fun theQueueIsClosedToNonApprovers() = runBlocking {
        t.route("GET /api/requests/config", body = config.replace("\"canApprove\":true", "\"canApprove\":false"))
        val s = AdminRequestsViewModel(t.requests).state.await { !it.loading }
        assertFalse(s.canApprove)
        assertTrue(t.requests("GET /api/requests?status=pending_approval&limit=50").isEmpty())
    }
}

class UploadViewModelTest {
    @get:Rule val tmp = TemporaryFolder()
    @get:Rule val main = EagerMainRule()
    private lateinit var t: A5Rig

    private class MemStore : UploadManifestStore {
        val m = HashMap<String, UploadManifest>()
        override fun save(manifest: UploadManifest) { m[manifest.sessionId] = manifest }
        override fun load(sessionId: String) = m[sessionId]
        override fun delete(sessionId: String) { m.remove(sessionId) }
        override fun all() = m.values.toList()
    }

    private class FileSource : UploadSource {
        override fun describe(uri: String) = when (uri) {
            "u1" -> PickedFile(uri, "01 - Dune.m4b", 300)
            "u2" -> PickedFile(uri, "notes.txt", 3)
            else -> null
        }
        override fun body(uri: String, offset: Long, length: Long, onBytes: (Long) -> Unit): RequestBody = error("not used")
    }

    private val queued = mutableListOf<String>()
    private val store = MemStore()

    private fun me() = A5Rig.member(listOf(MeLibrary("l1", "Books", "book", "listener", canUpload = true))).copy(
        uploads = UploadsAvailability(true, null, false, null, 100, 1000, 5),
    )

    private fun vm(): UploadViewModel {
        t = A5Rig(tmp.newFolder(), com.woodarddigital.soundbucket.music.FakeMeRepository(me()))
        t.route("GET /api/uploads", body = """{"uploads":[]}""")
        t.route("GET /api/uploaded", body = """{"groups":[],"total":0}""")
        val tracker = UploadTracker()
        val manager = UploadManager(t.uploadsApi, object : UploadScheduler {
            override fun enqueue(sessionId: String) { queued += sessionId }
            override fun cancel(sessionId: String) = Unit
        }, store, tracker)
        return UploadViewModel(t.me, t.uploadsApi, manager, FileSource(), tracker, FakeNetwork(true))
    }

    @After fun tearDown() = t.shutdown()

    @Test fun pickedFilesAreCheckedAndTheTitleIsPrefilled() = runBlocking {
        val vm = vm()
        vm.state.await { it.loaded }
        vm.onPicked(listOf("u1", "u2"))
        val s = vm.state.await { it.picked.size == 2 }
        assertEquals("Dune", s.form.title)
        assertEquals(listOf(null, "Not an audiobook file type"), s.perFileErrors)
        assertFalse(s.canStart)
        vm.removePicked("u2")
        assertTrue(vm.state.await { it.picked.size == 1 }.canStart)
    }

    @Test fun startCreatesTheSessionKeepsTheManifestAndQueuesTheWorker() = runBlocking {
        val vm = vm()
        t.route("POST /api/uploads", 201, """{"upload":{"id":"s9","libraryId":"l1","status":"open","chunkBytes":100,"declaredBytes":300,"files":[{"id":"f1","name":"01 - Dune.m4b","kind":"audio","size":300,"chunkCount":3,"status":"pending"}]}}""")
        vm.state.await { it.loaded }
        vm.onPicked(listOf("u1"))
        vm.state.await { it.canStart }
        vm.start()
        vm.state.await { it.message != null }
        val body = t.requests("POST /api/uploads").single().body.readUtf8()
        assertTrue(body, body.contains(""""libraryId":"l1"""") && body.contains(""""size":300""") && body.contains(""""title":"Dune""""))
        assertFalse(body.contains("author"))
        assertEquals(listOf("s9"), queued)
        assertEquals("u1", store.load("s9")!!.files.single().uri)
    }
}
