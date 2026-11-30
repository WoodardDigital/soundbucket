package com.woodarddigital.soundbucket.a5

import com.woodarddigital.soundbucket.admin.AccessLevel
import com.woodarddigital.soundbucket.admin.InviteAccess
import com.woodarddigital.soundbucket.admin.OptionalInt
import com.woodarddigital.soundbucket.admin.SizeUnit
import com.woodarddigital.soundbucket.admin.accessOf
import com.woodarddigital.soundbucket.admin.expiresIn
import com.woodarddigital.soundbucket.admin.parseOptionalInt
import com.woodarddigital.soundbucket.admin.parseSize
import com.woodarddigital.soundbucket.admin.purgeBlockedText
import com.woodarddigital.soundbucket.admin.toField
import com.woodarddigital.soundbucket.admin.toGrant
import com.woodarddigital.soundbucket.admin.withGrant
import com.woodarddigital.soundbucket.admin.withoutGrant
import com.woodarddigital.soundbucket.core.data.AdminOverview
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.model.AdminGrant
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.UploadsAvailability
import com.woodarddigital.soundbucket.library.LibraryRole
import com.woodarddigital.soundbucket.library.UploadRow
import com.woodarddigital.soundbucket.library.roleOf
import com.woodarddigital.soundbucket.library.uploadLibraries
import com.woodarddigital.soundbucket.library.uploadRowOf
import com.woodarddigital.soundbucket.requests.QueueTab
import com.woodarddigital.soundbucket.requests.chipLabel
import com.woodarddigital.soundbucket.requests.metaLine
import com.woodarddigital.soundbucket.requests.queueActions
import com.woodarddigital.soundbucket.requests.canDelete
import com.woodarddigital.soundbucket.requests.deleteConfirmText
import com.woodarddigital.soundbucket.requests.sentToLidarr
import com.woodarddigital.soundbucket.requests.statusLine
import com.woodarddigital.soundbucket.account.sessionName
import com.woodarddigital.soundbucket.core.model.MusicRequestView
import com.woodarddigital.soundbucket.core.model.SessionInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LibraryLogicTest {
    private val lib = { id: String, kind: String, role: String, up: Boolean? -> MeLibrary(id, id, kind, role, canUpload = up) }
    private fun uploads(available: Boolean = true, reason: String? = null, create: Boolean = false) =
        UploadsAvailability(available, reason, create, null, 50, 100, 10)

    @Test fun roleFollowsAdminThenLibraryAdmin() {
        assertEquals(LibraryRole.Admin, roleOf(A5Rig.admin()))
        assertEquals(LibraryRole.LibraryAdmin, roleOf(A5Rig.member(listOf(lib("a", "book", "library_admin", null)))))
        assertEquals(LibraryRole.Listener, roleOf(A5Rig.member(listOf(lib("a", "book", "listener", null)))))
    }

    @Test fun uploadRowIsHiddenOnOrOffAsTheWebDecides() {
        val me = A5Rig.member(listOf(lib("m", "music", "listener", true)))
        assertEquals(UploadRow.Hidden, uploadRowOf(me))
        assertEquals(UploadRow.On, uploadRowOf(me.copy(uploads = uploads())))
        assertEquals(UploadRow.Hidden, uploadRowOf(A5Rig.member().copy(uploads = uploads())))
        assertEquals(UploadRow.On, uploadRowOf(A5Rig.member().copy(uploads = uploads(create = true))))
        // Off: only an admin sees it, with the reason.
        assertEquals(UploadRow.Hidden, uploadRowOf(me.copy(uploads = uploads(false, "read_only"))))
        assertEquals(UploadRow.Off("Turned off: storage is read-only"), uploadRowOf(A5Rig.admin().copy(uploads = uploads(false, "read_only"))))
        assertEquals(UploadRow.Off("Turned off: uploads are disabled"), uploadRowOf(A5Rig.admin().copy(uploads = uploads(false, "disabled"))))
    }

    @Test fun uploadLibrariesSkipPodcastsAndNeedAGrantUnlessAdmin() {
        val libs = listOf(lib("b", "book", "listener", true), lib("m", "music", "listener", false), lib("p", "podcast", "library_admin", true))
        assertEquals(listOf("b"), uploadLibraries(A5Rig.member(libs)).map { it.id })
        assertEquals(listOf("b", "m"), uploadLibraries(A5Rig.admin(libs)).map { it.id })
    }
}

class AdminLogicTest {
    @Test fun sizeFieldsUseDecimalUnits() {
        assertEquals(1_500_000_000L, parseSize("1.5", SizeUnit.GB))
        assertEquals(250_000_000L, parseSize("250", SizeUnit.MB))
        assertEquals(1_500_000L, parseSize("1,5", SizeUnit.MB))
        assertNull(parseSize("abc", SizeUnit.GB))
        assertNull(parseSize("-1", SizeUnit.GB))
        assertEquals("10" to SizeUnit.GB, toField(10_000_000_000))
        assertEquals("250" to SizeUnit.MB, toField(250_000_000))
        assertEquals("0" to SizeUnit.GB, toField(0))
    }

    @Test fun optionalNumbersBlankMeansServerDefault() {
        assertEquals(OptionalInt.Blank, parseOptionalInt("  ", 0..50))
        assertEquals(OptionalInt.Value(7), parseOptionalInt("7", 0..50))
        assertEquals(OptionalInt.Invalid, parseOptionalInt("51", 0..50))
        assertEquals(OptionalInt.Invalid, parseOptionalInt("x", 0..50))
    }

    @Test fun expiryAndAccessWording() {
        val day = 86_400_000L
        assertEquals("Expires today", expiresIn(1000, 1000))
        assertEquals("Expires in 1 day", expiresIn(day, 0))
        assertEquals("Expires in 3 days", expiresIn(3 * day, 0))
        assertEquals(AccessLevel.LibraryAdmin, accessOf("library_admin"))
        assertEquals(AccessLevel.None, accessOf(null))
    }

    @Test fun inviteAccessBecomesGrants() {
        assertNull(InviteAccess.None.toGrant("l", true))
        assertEquals(true, InviteAccess.ListenerUpload.toGrant("l", true)?.canUpload)
        assertNull(InviteAccess.Listener.toGrant("p", false)?.canUpload)
        assertEquals("library_admin", InviteAccess.LibraryAdmin.toGrant("l", true)?.role)
    }

    @Test fun purgeBlockedReasons() {
        assertEquals("Storage is read-only", purgeBlockedText("read_only", 0))
        assertEquals("Finish or cancel the uploads into this library first", purgeBlockedText(null, 2))
        assertNull(purgeBlockedText(null, 0))
    }

    @Test fun grantsAreReplacedAndRemoved() {
        val o = AdminOverview(emptyList(), emptyList(), emptyList(), mapOf("l" to listOf(AdminGrant("l", "u1", "listener"))), emptyMap())
        val set = o.withGrant("l", AdminGrant("", "u1", "library_admin"))
        assertEquals(listOf("library_admin"), set.grants["l"]!!.map { it.role })
        assertTrue(set.withoutGrant("l", "u1").grants["l"]!!.isEmpty())
    }
}

class RequestsLogicTest {
    private fun req(status: String, progress: Double? = null, reason: String? = null) = MusicRequestView("r", status = status, progress = progress, reason = reason)

    @Test fun statusCopyMatchesTheWeb() {
        assertEquals("Waiting", chipLabel("pending_approval"))
        assertEquals("Downloading · 42%", statusLine(req("downloading", 0.42)))
        assertEquals("Not approved: too niche", statusLine(req("rejected", reason = "too niche")))
        assertEquals("Artist · 2019 · EP", metaLine("Artist", 2019, "EP"))
        assertEquals("Artist", metaLine("Artist", null, "Album"))
    }

    @Test fun approverActionsFollowTheStatus() {
        assertTrue(queueActions("pending_approval").approve)
        assertTrue(queueActions("pending_approval").reject)
        assertTrue(queueActions("failed").retry)
        assertTrue(!queueActions("available").cancel && !queueActions("available").retry)
        assertEquals(listOf("pending_approval"), QueueTab.Waiting.statuses)
    }

    @Test fun deleteFollowsTheServerRule() {
        val all = listOf("pending_approval", "rejected", "sent", "downloading", "imported", "available", "stalled", "failed", "cancelled")
        val mineOk = setOf("pending_approval", "available", "rejected", "cancelled", "failed")
        for (s in all) {
            assertEquals(s, s in mineOk, canDelete(MusicRequestView("r", status = s, mine = true), approver = false))
            assertTrue(s, canDelete(MusicRequestView("r", status = s, mine = false), approver = true))
        }
        // A follower who isn't the requester can't.
        assertTrue(!canDelete(MusicRequestView("r", status = "available", mine = false), approver = false))
        assertEquals(listOf("sent", "downloading", "imported", "stalled"), all.filter(::sentToLidarr))
    }

    @Test fun deletingSomethingLidarrKnowsAboutSaysLidarrKeepsIt() {
        assertTrue("Lidarr" in deleteConfirmText(MusicRequestView("r", title = "Abbey Road", status = "downloading")))
        assertEquals("Abbey Road will be removed from every list. This can't be undone.", deleteConfirmText(MusicRequestView("r", title = "Abbey Road", status = "available")))
    }

    @Test fun sessionNamesFallBack() {
        assertEquals("Pixel 9 (Android)", sessionName(SessionInfo("1", "device", "Pixel 9 (Android)")))
        assertEquals("Device", sessionName(SessionInfo("1", "device")))
        assertEquals("Web browser", sessionName(SessionInfo("1", "web")))
    }
}
