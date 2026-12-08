package com.woodarddigital.soundbucket.podcasts

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.woodarddigital.soundbucket.screenshot.flush
import com.woodarddigital.soundbucket.screenshot.tap
import com.woodarddigital.soundbucket.screenshot.tapText
import com.woodarddigital.soundbucket.screenshot.typeInto
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.MeUser
import com.woodarddigital.soundbucket.core.data.Online
import com.woodarddigital.soundbucket.core.model.DiscoverResult
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.PodcastCapabilities
import com.woodarddigital.soundbucket.core.model.StorageUsage
import com.woodarddigital.soundbucket.music.FakeLibraryUi
import com.woodarddigital.soundbucket.music.LocalLibraryUi
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private val libP = MeLibrary("lib-p", "Podcasts", "podcast", "listener")
private val libAdmin = MeLibrary("lib-p", "Podcasts", "podcast", "library_admin")
private fun me(admin: Boolean = false, vararg libs: MeLibrary, disabled: Boolean = false) = MeSnapshot(
    user = MeUser("u", "u", null, admin, false, false), libraries = libs.toList(), podcastsDisabled = disabled,
)
private val allowPreserve = PodcastCapabilities(enabled = true, preserve = true, discovery = true)
private val readOnly = PodcastCapabilities(enabled = true, preserve = false, preserveReason = "read_only", discovery = true)

/** Who may do what with a podcast, from the show's `canManage` and the account's roles (the web's rules). */
class PodcastGatingTest {
    private fun show(manage: Boolean, mode: String = "stream", preserved: Int = 0) = detail("p1", manage = manage).copy(libraryId = "lib-p", storageMode = mode, preservedCount = preserved)

    @Test fun anyoneWithAPodcastLibraryMayAddWhilePodcastsAreOn() {
        assertTrue(PodcastGating.canAdd(me(false, libP)))
        assertFalse(PodcastGating.canAdd(me(false)))
        assertFalse(PodcastGating.canAdd(me(false, libP, disabled = true)))
    }

    @Test fun theManagementMenuIsForManagersOnly() {
        assertTrue(PodcastGating.canManageMenu(show(true)))
        assertFalse(PodcastGating.canManageMenu(show(false)))
    }

    @Test fun pinningNeedsManageAndALibraryAdminOrServerAdmin() {
        assertFalse("a listener who added the feed", PodcastGating.canPin(show(true), me(false, libP)))
        assertTrue(PodcastGating.canPin(show(true), me(false, libAdmin)))
        assertTrue(PodcastGating.canPin(show(true), me(true, libP)))
        assertFalse("admin of another library", PodcastGating.canPin(show(true), me(false, MeLibrary("other", "x", "podcast", "library_admin"))))
        assertFalse(PodcastGating.canPin(show(false), me(true, libAdmin)))
    }

    @Test fun clearSavedCopiesNeedsAStreamShowThatStillHoldsCopies() {
        assertTrue(PodcastGating.canClearPreserved(show(true, "stream", 3)))
        assertFalse(PodcastGating.canClearPreserved(show(true, "stream", 0)))
        assertFalse(PodcastGating.canClearPreserved(show(true, "preserve", 3)))
        assertFalse(PodcastGating.canClearPreserved(show(false, "stream", 3)))
    }

    @Test fun deletingCopiesIsOfferedOnlyWhenTheServerCanStoreAndTheShowHasCopies() {
        assertTrue(PodcastGating.canDeletePreserved(show(true, "preserve", 2), allowPreserve))
        assertFalse(PodcastGating.canDeletePreserved(show(true, "preserve", 0), allowPreserve))
        assertFalse(PodcastGating.canDeletePreserved(show(true, "preserve", 2), readOnly))
        assertFalse(PodcastGating.canDeletePreserved(show(true, "preserve", 2), null))
    }

    @Test fun pinningNeedsStorageUnlessItIsTakingAPinAway() {
        assertTrue(PodcastGating.pinEnabled(false, allowPreserve))
        assertTrue(PodcastGating.pinEnabled(false, null))
        assertFalse(PodcastGating.pinEnabled(false, readOnly))
        assertTrue(PodcastGating.pinEnabled(true, readOnly))
    }

    @Test fun errorTextsFollowTheWebAndRateLimitsReadGracefully() {
        assertEquals("You're offline", podcastFailureText(Online.Offline))
        assertEquals("That address isn't a podcast feed.", podcastFailureText(Online.Failed(422, "not_a_feed", "x")))
        assertEquals("Podcasts are turned off on this server.", podcastFailureText(Online.Failed(503, "podcasts_disabled", "x")))
        assertEquals("Too many tries. Wait a moment.", podcastFailureText(Online.Failed(429, "something_new", "x")))
        assertEquals("Couldn't add that podcast. Try again.", podcastFailureText(Online.Failed(500, "internal_error", "x")))
        assertEquals("Too many tries. Wait a moment.", discoverFailureText(Online.Failed(429, "rate_limited", "x", 30)))
        assertEquals("Search is unavailable right now.", discoverFailureText(Online.Failed(502, "search_unavailable", "x")))
    }

    @Test fun storageBlockedTextNamesTheReason() {
        assertNull(preserveBlockedText(allowPreserve))
        assertEquals("Storage is read-only", preserveBlockedText(readOnly))
        assertEquals("No storage allowance", preserveBlockedText(readOnly.copy(preserveReason = "no_allowance")))
        assertEquals("Storage full: 1 MB of 2 MB used", preserveBlockedText(readOnly.copy(preserveReason = "full", storage = StorageUsage(1_000_000, 2_000_000))))
    }

    @Test fun retentionIsCheckedAgainstTheServersLimits() {
        assertTrue(retentionValid(RetentionChoice.All, null))
        assertTrue(retentionValid(RetentionChoice.LastN, 1000))
        assertFalse(retentionValid(RetentionChoice.LastN, 1001))
        assertFalse(retentionValid(RetentionChoice.Days, 0))
        assertTrue(retentionValid(RetentionChoice.Days, 3650))
        assertFalse(StorageDraft(preserve = true, retention = RetentionChoice.Days, retentionValue = "").valid)
        assertTrue(StorageDraft(preserve = false, retention = RetentionChoice.Days, retentionValue = "").valid)
    }

    @Test fun theRequestBodiesCarryStorageFieldsOnlyWhenSavingIsOnAndAllowed() {
        val saving = StorageDraft(preserve = true, retention = RetentionChoice.LastN, retentionValue = "25", keepVideo = true, backfill = "5")
        val create = saving.toCreate("lib-p", " https://x/feed ", preserveAllowed = true)
        assertEquals("https://x/feed", create.feedUrl)
        assertEquals("preserve", create.storageMode)
        assertEquals(25, create.retention?.value)
        assertEquals(5, create.backfill)
        val blocked = saving.toCreate("lib-p", "https://x/feed", preserveAllowed = false)
        assertNull(blocked.storageMode)
        assertEquals("stream", StorageDraft().toPatch().storageMode)
        assertNull(StorageDraft(preserve = true, retention = RetentionChoice.All, backfill = "0").toPatch().backfill)
        assertNull(StorageDraft(preserve = true, retention = RetentionChoice.All).toPatch().retention?.value)
    }
}

/** The add sheet, mode sheet, show menu and episode sheet, through a fake [LibraryUi]. */
class PodcastWritesUiTest : ScreenshotTest() {
    private fun show(ui: FakeLibraryUi, content: @androidx.compose.runtime.Composable () -> Unit) {
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1500)) {
            CompositionLocalProvider(LocalLibraryUi provides ui) { content() }
        }
    }

    private val result = DiscoverResult("Slow Radio", "Ann", "https://slow.example/feed.xml", "42", 120)

    @Test fun pastingAFeedAddsItInTheOnlyLibraryAndOpensIt() {
        val ui = FakeLibraryUi(podcastLibraries = listOf(libP))
        ui.onlineFake.create = { Online.Ok(detail("new1")) }
        var added: String? = null
        show(ui) { AddPodcastContent(allowPreserve, onAdded = { added = it }, onOpenExisting = {}) }
        val c = screenshots.compose
        c.onNodeWithTag(PodcastSheetTags.Submit).assertIsNotEnabled()
        screenshots.typeInto(PodcastSheetTags.FeedUrl, "https://example.com/feed.xml")
        c.onNodeWithTag(PodcastSheetTags.Submit).assertIsEnabled()
        screenshots.tap(PodcastSheetTags.Submit, frames = 2)
        assertEquals("new1", added)
        assertEquals("lib-p", ui.onlineFake.created?.libraryId)
        assertNull("stream mode sends no storage fields", ui.onlineFake.created?.storageMode)
    }

    @Test fun searchingTheDirectoryWaitsForTwoLettersThenPicksAFeed() {
        val ui = FakeLibraryUi(podcastLibraries = listOf(libP))
        ui.onlineFake.discover = Online.Ok(listOf(result))
        show(ui) { AddPodcastContent(allowPreserve, {}, {}) }
        val c = screenshots.compose
        screenshots.typeInto(PodcastSheetTags.Search, "s", frames = 3)
        assertTrue(ui.onlineFake.calls.isEmpty())
        screenshots.typeInto(PodcastSheetTags.Search, "lo", frames = 3)
        assertEquals(listOf("discover:slo"), ui.onlineFake.calls)
        c.onNodeWithText("Slow Radio").assertIsDisplayed()
        c.onNodeWithText("Ann · 120 episodes").assertIsDisplayed()
        screenshots.tap(PodcastSheetTags.result(result.feedUrl))
        c.onNodeWithTag(PodcastSheetTags.Submit).assertIsEnabled()
    }

    @Test fun aRateLimitedSearchSaysToWaitAndTheDirectoryIsHiddenWithoutDiscovery() {
        val ui = FakeLibraryUi(podcastLibraries = listOf(libP))
        ui.onlineFake.discover = Online.Failed(429, "rate_limited", "x", 30)
        show(ui) { AddPodcastContent(allowPreserve, {}, {}) }
        val c = screenshots.compose
        screenshots.typeInto(PodcastSheetTags.Search, "slow", frames = 3)
        c.onNodeWithText("Too many tries. Wait a moment.").assertIsDisplayed()
    }

    @Test fun theDirectorySearchIsHiddenWhenTheServerHasNoDiscovery() {
        show(FakeLibraryUi(podcastLibraries = listOf(libP))) { AddPodcastContent(allowPreserve.copy(discovery = false), {}, {}) }
        screenshots.compose.onNodeWithTag(PodcastSheetTags.Search).assertDoesNotExist()
        screenshots.compose.onNodeWithTag(PodcastSheetTags.FeedUrl).assertIsDisplayed()
    }

    @Test fun anAlreadyAddedFeedLinksToTheExistingShow() {
        val ui = FakeLibraryUi(podcastLibraries = listOf(libP))
        ui.onlineFake.create = { Online.Failed(409, "already_subscribed", "x", podcastId = "p9") }
        var opened: String? = null
        show(ui) { AddPodcastContent(allowPreserve, {}, onOpenExisting = { opened = it }) }
        val c = screenshots.compose
        screenshots.typeInto(PodcastSheetTags.FeedUrl, "https://example.com/feed.xml")
        screenshots.tap(PodcastSheetTags.Submit, frames = 2)
        c.onNodeWithText("Already added").assertIsDisplayed()
        screenshots.tap(PodcastSheetTags.OpenExisting)
        assertEquals("p9", opened)
    }

    @Test fun anAlreadyAddedYoutubeSourceOffersOpenItWhenTheServerNamesTheShow() {
        val ui = FakeLibraryUi(podcastLibraries = listOf(libP))
        ui.onlineFake.youtubeEnabled = Online.Ok(true)
        ui.onlineFake.resolved = Online.Ok(com.woodarddigital.soundbucket.core.model.YoutubeResolved("channel", "UC_EXAMPLE1", "Example Channel", alreadyAdded = true, podcastId = "p7"))
        var opened: String? = null
        show(ui) { AddPodcastContent(allowPreserve, {}, onOpenExisting = { opened = it }) }
        screenshots.flush(3)
        screenshots.tapText("YouTube channel or playlist")
        screenshots.typeInto(PodcastSheetTags.YoutubeInput, "https://www.youtube.com/channel/UC_EXAMPLE1")
        screenshots.tap(PodcastSheetTags.YoutubeLookup, frames = 3)
        screenshots.compose.onNodeWithTag(PodcastSheetTags.YoutubeAlreadyAdded).assertIsDisplayed()
        screenshots.tap(PodcastSheetTags.YoutubeOpenExisting)
        assertEquals("p7", opened)
    }

    @Test fun theYoutubeOptionIsHiddenWhileTheServerHasYoutubeOff() {
        show(FakeLibraryUi(podcastLibraries = listOf(libP))) { AddPodcastContent(allowPreserve, {}, {}) }
        screenshots.flush(3)
        screenshots.compose.onNodeWithTag(PodcastSheetTags.SourceChoice).assertDoesNotExist()
    }

    @Test fun theYoutubeOptionIsOfferedWhileTheServerSaysYoutubeIsOn() {
        val ui = FakeLibraryUi(podcastLibraries = listOf(libP))
        ui.onlineFake.youtubeEnabled = Online.Ok(true)
        show(ui) { AddPodcastContent(allowPreserve, {}, {}) }
        screenshots.flush(3)
        screenshots.compose.onNodeWithTag(PodcastSheetTags.SourceChoice).assertIsDisplayed()
        screenshots.compose.onNodeWithText("YouTube channel or playlist").assertIsDisplayed()
    }

    @Test fun addingAYoutubeChannelLooksItUpThenSendsTheOptionsWithShortsSkippedByDefault() {
        val ui = FakeLibraryUi(podcastLibraries = listOf(libP))
        ui.onlineFake.youtubeEnabled = Online.Ok(true)
        ui.onlineFake.resolved = Online.Ok(com.woodarddigital.soundbucket.core.model.YoutubeResolved("channel", "UC_EXAMPLE1", "Example Channel"))
        ui.onlineFake.createYoutube = { Online.Ok(com.woodarddigital.soundbucket.core.model.YoutubeCreated("yt1")) }
        var added: String? = null
        show(ui) { AddPodcastContent(allowPreserve, onAdded = { added = it }, onOpenExisting = {}) }
        val c = screenshots.compose
        screenshots.flush(3)
        screenshots.tapText("YouTube channel or playlist")
        c.onNodeWithTag(PodcastSheetTags.YoutubeLookup).assertIsNotEnabled()
        screenshots.typeInto(PodcastSheetTags.YoutubeInput, "https://www.youtube.com/channel/UC_EXAMPLE1")
        screenshots.tap(PodcastSheetTags.YoutubeLookup, frames = 3)
        assertEquals(listOf("youtube_resolve:https://www.youtube.com/channel/UC_EXAMPLE1"), ui.onlineFake.calls)
        c.onNodeWithText("Example Channel").assertIsDisplayed()
        screenshots.tap(PodcastSheetTags.YoutubeSubmit, frames = 3)
        assertEquals("yt1", added)
        val req = ui.onlineFake.createdYoutube!!
        assertEquals("lib-p", req.libraryId)
        assertEquals("youtube", req.source.type)
        assertEquals("channel", req.source.kind)
        assertEquals("UC_EXAMPLE1", req.source.id)
        assertTrue("Skip Shorts is on by default", req.source.options.skipShorts)
        assertTrue(req.source.options.audioOnly)
        assertEquals(10, req.source.options.backfill)
        assertEquals("preserve", req.storageMode)
    }

    @Test fun youtubeFailuresExplainThemselvesAndAnExistingShowLinks() {
        val ui = FakeLibraryUi(podcastLibraries = listOf(libP))
        ui.onlineFake.youtubeEnabled = Online.Ok(true)
        ui.onlineFake.resolved = Online.Failed(422, "youtube_video_not_supported", "x")
        show(ui) { AddPodcastContent(allowPreserve, {}, {}) }
        val c = screenshots.compose
        screenshots.flush(3)
        screenshots.tapText("YouTube channel or playlist")
        screenshots.typeInto(PodcastSheetTags.YoutubeInput, "https://youtu.be/abc")
        screenshots.tap(PodcastSheetTags.YoutubeLookup, frames = 3)
        c.onNodeWithText("That is a single video. Paste a channel or playlist link instead.").assertIsDisplayed()
    }

    @Test fun youtubeOptionsAreValidatedAndMapped() {
        val d = YoutubeDraft(maxMinutes = "90", backfill = "50", skipShorts = false, audioOnly = false)
        assertTrue(d.valid)
        val o = d.options()
        assertEquals(90, o.maxMinutes); assertEquals(50, o.backfill); assertFalse(o.skipShorts); assertFalse(o.audioOnly)
        assertFalse(YoutubeDraft(backfill = "51").valid)
        assertFalse(YoutubeDraft(maxMinutes = "0").valid)
        assertNull(YoutubeDraft().options().maxMinutes)
        assertTrue(YoutubeDraft().options().skipShorts)
    }

    @Test fun aBadFeedAndAnOfflineAddExplainThemselves() {
        val ui = FakeLibraryUi(podcastLibraries = listOf(libP))
        ui.onlineFake.create = { Online.Failed(422, "not_a_feed", "x") }
        show(ui) { AddPodcastContent(allowPreserve, {}, {}) }
        val c = screenshots.compose
        screenshots.typeInto(PodcastSheetTags.FeedUrl, "https://example.com/page")
        screenshots.tap(PodcastSheetTags.Submit, frames = 2)
        c.onNodeWithText("That address isn't a podcast feed.").assertIsDisplayed()
    }

    @Test fun theModeSheetSavesStreamAndShowsWhySavingIsBlocked() {
        val ui = FakeLibraryUi()
        ui.onlineFake.patch = Online.Ok(detail("p1"))
        var saved = 0
        show(ui) { ModeSheetContent(detail("p1", manage = true).copy(storageMode = "preserve", preservedCount = 4), readOnly, onSaved = { saved++ }) }
        val c = screenshots.compose
        c.onNodeWithText("Storage is read-only").assertIsDisplayed()
        screenshots.tapText("Stream (default)")
        c.onNodeWithText("Switching to Stream keeps the 4 copies already on the server.").assertIsDisplayed()
        screenshots.tap(PodcastSheetTags.ModeSave, frames = 2)
        assertEquals("stream", ui.onlineFake.patched?.storageMode)
        assertEquals(1, saved)
    }

    @Test fun aRefusedModeChangeShowsTheServersReason() {
        val ui = FakeLibraryUi()
        ui.onlineFake.patch = Online.Failed(403, "no_storage_allowance", "x")
        show(ui) { ModeSheetContent(detail("p1", manage = true), allowPreserve, onSaved = {}) }
        val c = screenshots.compose
        screenshots.tap(PodcastSheetTags.ModeSave, frames = 2)
        c.onNodeWithText("You have no storage allowance, so episodes can't be saved. Streaming works.").assertIsDisplayed()
    }

    // --- the show menu ---

    private fun menu(ui: FakeLibraryUi, show: com.woodarddigital.soundbucket.core.model.PodcastDetail, caps: PodcastCapabilities? = allowPreserve, say: (String) -> Unit = {}, removed: () -> Unit = {}) {
        show(ui) { ShowMenuButton(show, caps, onRemoved = removed, say = say) }
        screenshots.tap(ShowMenuTags.More)
    }

    @Test fun aListenerSeesOnlyTheWebsite() {
        menu(FakeLibraryUi(), detail("p1", manage = false).copy(siteUrl = "https://slow.example"))
        val c = screenshots.compose
        c.onNodeWithTag(ShowMenuTags.Website).assertExists()
        c.onNodeWithTag(ShowMenuTags.Refresh).assertDoesNotExist()
        c.onNodeWithTag(ShowMenuTags.Remove).assertDoesNotExist()
        c.onNodeWithTag(ShowMenuTags.CopyFeed).assertDoesNotExist()
    }

    @Test fun aManagerCanRefreshAndRateLimitsReadGracefully() {
        val ui = FakeLibraryUi()
        ui.onlineFake.refresh = Online.Failed(429, "rate_limited", "x", 60)
        val said = mutableListOf<String>()
        menu(ui, detail("p1", manage = true), say = { said += it })
        screenshots.tap(ShowMenuTags.Refresh, frames = 2)
        assertEquals(listOf("refresh:p1"), ui.onlineFake.calls)
        assertEquals(listOf("Too many tries. Wait a moment."), said)
    }

    @Test fun offlineDisablesRefresh() {
        menu(FakeLibraryUi(offline = true), detail("p1", manage = true))
        screenshots.compose.onNodeWithTag(ShowMenuTags.Refresh).assertIsNotEnabled()
    }

    @Test fun removingAsksAboutPreservedCopiesOnlyWhenTheShowHasThem() {
        val ui = FakeLibraryUi()
        var removed = 0
        menu(ui, detail("p1", manage = true).copy(storageMode = "preserve", preservedCount = 3), removed = { removed++ })
        val c = screenshots.compose
        screenshots.tap(ShowMenuTags.Remove)
        c.onNodeWithTag(PodcastSheetTags.DeleteCopies).assertIsDisplayed()
        screenshots.tap(PodcastSheetTags.DeleteCopies)
        screenshots.tap(PodcastSheetTags.RemoveConfirm, frames = 2)
        assertEquals(listOf("delete:p1:true"), ui.onlineFake.calls)
        assertEquals(1, removed)
    }

    @Test fun removingAShowWithoutCopiesHasNoDeleteChoiceAndAFailureKeepsTheShow() {
        val ui = FakeLibraryUi()
        ui.onlineFake.delete = Online.Failed(409, "bucket_read_only", "x")
        val said = mutableListOf<String>()
        var removed = 0
        menu(ui, detail("p1", manage = true), say = { said += it }, removed = { removed++ })
        val c = screenshots.compose
        screenshots.tap(ShowMenuTags.Remove)
        c.onNodeWithTag(PodcastSheetTags.DeleteCopies).assertDoesNotExist()
        screenshots.tap(PodcastSheetTags.RemoveConfirm, frames = 2)
        assertEquals(0, removed)
        assertEquals(listOf(READ_ONLY_TEXT), said)
    }

    @Test fun clearSavedCopiesIsAskedFirstAndReportsTheCount() {
        val ui = FakeLibraryUi()
        val said = mutableListOf<String>()
        menu(ui, detail("p1", manage = true).copy(storageMode = "stream", preservedCount = 2), say = { said += it })
        val c = screenshots.compose
        screenshots.tap(ShowMenuTags.Clear)
        screenshots.tapText("Clear", frames = 2)
        assertEquals(listOf("clear:p1:false"), ui.onlineFake.calls)
        assertEquals(listOf("Marked 2 copies for cleanup"), said)
    }

    // --- the episode sheet ---

    @Test fun theEpisodeSheetOffersPinOnlyToLibraryAdminsAndPinsThroughTheWriter() {
        val ui = FakeLibraryUi()
        val ep = episode("e1", pubDate = NOW - DAY)
        var toggled = 0
        show(ui) {
            EpisodeSheetContent(
                EpisodeSheetUi(ep, "About", EpisodeSheetUi.Phase.Loaded), NOW, {},
                pin = PinAction(pinned = false, enabled = true, note = "Pinned episodes are copied to the server's storage.", onToggle = { toggled++; ui.write({ setEpisodePinned("e1", true) }) }),
            )
        }
        screenshots.compose.onNodeWithText("Keep on server").assertIsDisplayed().performClick()
        assertEquals(1, toggled)
        assertEquals(listOf("pin:e1:true"), ui.writer.calls)
    }

    @Test fun withoutPinRightsTheSheetHasNoPinButton() {
        show(FakeLibraryUi()) { EpisodeSheetContent(EpisodeSheetUi(episode("e1", pubDate = NOW - DAY), "About", EpisodeSheetUi.Phase.Loaded), NOW, {}) }
        screenshots.compose.onNodeWithTag("sheet_pin").assertDoesNotExist()
        screenshots.compose.onNodeWithTag("sheet_play").assertIsDisplayed()
    }

    @Test fun aPinnedEpisodeOffersToStopKeepingIt() {
        show(FakeLibraryUi()) {
            EpisodeSheetContent(
                EpisodeSheetUi(episode("e1", pubDate = NOW).copy(pinned = true), null, EpisodeSheetUi.Phase.Loaded), NOW, {},
                pin = PinAction(pinned = true, enabled = true, note = READ_ONLY_TEXT, onToggle = {}),
            )
        }
        screenshots.compose.onNodeWithText("Stop keeping on server").assertIsDisplayed()
    }
}
