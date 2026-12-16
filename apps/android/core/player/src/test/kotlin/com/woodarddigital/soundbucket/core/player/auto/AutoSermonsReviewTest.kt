package com.woodarddigital.soundbucket.core.player.auto

import androidx.media3.common.util.UnstableApi
import com.woodarddigital.soundbucket.core.model.PersonRef
import com.woodarddigital.soundbucket.core.model.SermonProgress
import com.woodarddigital.soundbucket.core.model.SermonSummary
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/**
 * Pre-ship review. Continue Listening can now start with a sermon (`kind: "sermon"`). The car's "resume" (a voice
 * request with no words, and the Recent slot) reads the first Continue Listening entry; before sermons that was always a
 * book or an episode. A sermon plays through the book machinery with its id (see `RepositorySpokenSource.lastListening`).
 */
@UnstableApi
@RunWith(RobolectricTestRunner::class)
class AutoSermonsReviewTest {
    private val source = FakeAutoSource()
    private val tree = AutoBrowseTree(source, CoverUris("com.test.covers"), AutoIcons("com.test"))

    private val sermon = SermonSummary(
        id = "s1", libraryId = "l-sermons", title = "Faith", preacher = PersonRef("p1", "Pastor Example"),
        durationMs = 600_000, progress = SermonProgress(120_000, 600_000, played = false, updatedAt = 9),
    )

    @Test fun anEmptyVoiceRequestResumesSomethingWhenASermonIsTheLatest() = runBlocking {
        source.continueEntries = listOf(sermon, book("b1"))
        assertNotNull("nothing plays: the sermon entry is not handled and the book after it is never reached", tree.resolveSearch("", null))
    }

    @Test fun theRecentSlotIsNotEmptyWhenASermonIsTheLatest() = runBlocking {
        source.continueEntries = listOf(sermon, book("b1"))
        assertEquals(1, tree.children(AutoIds.RECENT_ID, 0, 10)!!.size)
    }
}
