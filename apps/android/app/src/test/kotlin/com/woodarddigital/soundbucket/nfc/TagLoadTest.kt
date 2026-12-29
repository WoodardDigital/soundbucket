package com.woodarddigital.soundbucket.nfc

import com.woodarddigital.soundbucket.core.data.RefreshResult
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

/** How a refresh and the saved copy decide what a tag's item is. */
class TagLoadTest {
    private val saved = "saved"

    private suspend fun run(result: RefreshResult, copy: String?, usable: (String) -> Boolean = { true }) =
        load({ result }, { copy }, usable)

    @Test fun `a good refresh and a saved copy is found`() = runTest {
        assertEquals(TagLookup.Found(saved), run(RefreshResult.Ok(), saved))
    }

    @Test fun `a good refresh with nothing saved is not found`() = runTest {
        assertEquals(TagLookup.NotFound, run(RefreshResult.Ok(), null))
    }

    @Test fun `a 404 or 403 is not found even when a copy is saved`() = runTest {
        assertEquals(TagLookup.NotFound, run(RefreshResult.Error("not_found", "x", 404), saved))
        assertEquals(TagLookup.NotFound, run(RefreshResult.Error("forbidden", "x", 403), saved))
    }

    @Test fun `no connection with a saved copy plays the copy`() = runTest {
        assertEquals(TagLookup.Found(saved), run(RefreshResult.Offline, saved))
    }

    @Test fun `no connection and nothing saved says offline`() = runTest {
        assertEquals(TagLookup.Offline, run(RefreshResult.Offline, null))
    }

    @Test fun `a copy with nothing usable in it does not count when the refresh failed`() = runTest {
        assertEquals(TagLookup.Offline, run(RefreshResult.Offline, saved, usable = { false }))
        // After a good refresh the empty copy is the truth.
        assertEquals(TagLookup.Found(saved), run(RefreshResult.Ok(), saved, usable = { false }))
    }

    @Test fun `another error with nothing saved is a failure`() = runTest {
        assertEquals(TagLookup.Failed, run(RefreshResult.Error("server", "x", 500), null))
    }
}
