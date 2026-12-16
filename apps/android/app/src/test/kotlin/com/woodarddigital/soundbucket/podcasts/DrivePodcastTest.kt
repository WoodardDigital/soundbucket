package com.woodarddigital.soundbucket.podcasts

import com.woodarddigital.soundbucket.core.model.LibraryUploads
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.PodcastCapabilities
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.managementMessage
import com.woodarddigital.soundbucket.drive.PODCAST_HELP
import com.woodarddigital.soundbucket.drive.effectiveKind
import com.woodarddigital.soundbucket.drive.kindOptions
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DrivePodcastTest {
    private fun lib(type: String?, uploads: LibraryUploads? = null) =
        MeLibrary("l", "Shows", "podcast", "listener", storageType = type, uploads = uploads)

    @Test fun kindPickerHidesPodcastsWhenServerSaysNothing() {
        assertEquals(listOf("music", "book", "sermon"), kindOptions(null).map { it.value })
    }

    @Test fun kindPickerEnablesPodcastsWithHelpWhenAllowed() {
        val p = kindOptions(true).last()
        assertEquals("podcast", p.value)
        assertEquals("Podcasts", p.label)
        assertFalse(p.disabled)
        assertEquals(PODCAST_HELP, p.help)
        assertEquals("New episodes you choose to keep are saved into this folder in your Google Drive.", p.help)
    }

    @Test fun kindPickerShowsPodcastsDisabledWithReasonWhenNotAllowed() {
        val p = kindOptions(false, "read_only_scope").last()
        assertTrue(p.disabled)
        assertEquals("Podcasts are saved into the folder, so SoundBucket needs permission to add files. Reconnect with uploads allowed.", p.reason)
        assertTrue(kindOptions(false, "folder_read_only").last().reason!!.endsWith("Pick a folder you can write to."))
    }

    @Test fun createSendsPodcastOnlyWhenAllowed() {
        assertEquals("podcast", effectiveKind("podcast", true))
        assertEquals("music", effectiveKind("podcast", false))
        assertEquals("music", effectiveKind("podcast", null))
        assertEquals("book", effectiveKind("book", null))
    }

    @Test fun driveLibraryStorageIgnoresServerAllowance() {
        val noAllowance = PodcastCapabilities(preserve = false, preserveReason = "no_allowance")
        val s = podcastStorageFor(lib("gdrive"), noAllowance)
        assertEquals(PodcastStorageWhere.Drive, s.where)
        assertTrue(s.allowed)
        assertNull(s.blocked)
        assertTrue(s.preserveHelp.contains("Google Drive"))
        assertEquals("Saved to your Google Drive", s.savedLabel)
    }

    @Test fun driveLibraryBlockedOnlyWhenUploadsUnavailable() {
        val s = podcastStorageFor(lib("gdrive", LibraryUploads(available = false, reason = "read_only")), PodcastCapabilities(preserve = true))
        assertFalse(s.allowed)
        assertEquals("Google Drive can't be written to right now. Reconnect to save episodes.", s.blocked)
    }

    @Test fun serverLibraryFollowsCapabilities() {
        val s = podcastStorageFor(lib("s3"), PodcastCapabilities(preserve = false, preserveReason = "read_only"))
        assertEquals(PodcastStorageWhere.Server, s.where)
        assertFalse(s.allowed)
        assertEquals("Storage is read-only", s.blocked)
        assertTrue(podcastStorageFor(lib(null), PodcastCapabilities(preserve = true)).allowed)
        assertEquals("Save episodes to storage", s.saveLabel)
    }

    @Test fun driveErrorMessages() {
        assertEquals(
            "Podcasts are saved into the folder, so SoundBucket needs permission to add files there. Reconnect with uploads allowed, or pick a folder you can write to.",
            ApiException(409, "drive_podcast_needs_write", "x").managementMessage(),
        )
        assertEquals("Saving to Google Drive is turned off on this server.", ApiException(409, "drive_read_only", "x").managementMessage())
        assertEquals("Your Google Drive is full. Free some space in Drive, then try again.", ApiException(507, "storage_full", "x").managementMessage())
        assertEquals("Your Google Drive is full. Free some space in Drive, then try again.", ADD_ERRORS["storage_full"])
    }
}
