package com.woodarddigital.soundbucket.core.player.auto

import android.net.Uri
import com.woodarddigital.soundbucket.core.network.CoverSize
import java.io.File
import java.io.FileNotFoundException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class CoverUrisTest {
    @get:Rule val tmp = TemporaryFolder()
    private val uris = CoverUris("com.test.covers")

    @Test fun builtUrisParseBack() {
        val u = uris.thumb("abc-123", "h1")
        assertEquals("content://com.test.covers/cover/abc-123?s=thumb&v=h1", u.toString())
        assertEquals(CoverRequest("abc-123", "h1", CoverSize.Thumb), uris.parse(u))
        assertEquals(CoverRequest("x", null, CoverSize.Full), uris.parse(uris.full("x", null)))
    }

    @Test fun onlyTheExactShapeIsAllowed() {
        val bad = listOf(
            "content://other.authority/cover/abc?s=thumb",
            "content://com.test.covers/other/abc?s=thumb",
            "content://com.test.covers/cover/abc/extra?s=thumb",
            "content://com.test.covers/cover?s=thumb",
            "content://com.test.covers/cover/abc?s=huge",
            "content://com.test.covers/cover/abc",
            "content://com.test.covers/cover/abc?s=thumb&x=1",
            "content://com.test.covers/cover/abc?s=thumb&v=a%2Fb",
            "content://com.test.covers/cover/..?s=thumb",
            "content://com.test.covers/cover/%2E%2E%2Fetc?s=thumb",
            "content://com.test.covers/cover/a%2Fb?s=thumb",
            "file:///etc/passwd",
            "https://com.test.covers/cover/abc?s=thumb",
        )
        for (b in bad) assertNull(b, uris.parse(Uri.parse(b)))
    }

    @Test fun anOverlongIdIsRefused() {
        assertNull(uris.parse(Uri.parse("content://com.test.covers/cover/${"a".repeat(129)}?s=thumb")))
        assertTrue(uris.parse(Uri.parse("content://com.test.covers/cover/${"a".repeat(128)}?s=thumb")) != null)
    }

    @Test fun filesAreNamedByHashAndLoadedOnce() = runBlocking {
        var loads = 0
        val files = CoverFiles(tmp.newFolder("c"), load = { loads++; byteArrayOf(1, 2, 3) })
        val r = CoverRequest("a", "h", CoverSize.Thumb)
        val f1 = files.fileFor(r)
        val f2 = files.fileFor(r)
        assertEquals(f1, f2)
        assertEquals(1, loads)
        assertTrue(f1.name.matches(Regex("[0-9a-f]{64}\\.jpg")))
        assertEquals(listOf<Byte>(1, 2, 3), f1.readBytes().toList())
        assertFalse(CoverFiles.name(r) == CoverFiles.name(r.copy(size = CoverSize.Full)))
    }

    @Test fun aCoverThatCannotBeLoadedIsNotFound() {
        val files = CoverFiles(tmp.newFolder("d"), load = { null })
        try {
            runBlocking { files.fileFor(CoverRequest("a", null, CoverSize.Thumb)) }
            throw AssertionError("expected FileNotFoundException")
        } catch (_: FileNotFoundException) {
        }
    }

    @Test fun oldFilesAreTrimmed() = runBlocking {
        val dir = tmp.newFolder("e")
        val files = CoverFiles(dir, load = { byteArrayOf(9) }, maxFiles = 3)
        for (i in 1..6) files.fileFor(CoverRequest("id$i", null, CoverSize.Thumb)).setLastModified(1000L * i)
        assertTrue((dir.listFiles() as Array<File>).count { it.name.endsWith(".jpg") } <= 3)
    }

    @Test fun idsParseAndRejectJunk() {
        assertEquals(AutoIds.Node.Track("album", "a 1", "t1"), AutoIds.parse(AutoIds.track("album", "a 1", "t1")))
        assertNull(AutoIds.parse("t:bogus:a:b"))
        assertNull(AutoIds.parse("t:album:a"))
        assertNull(AutoIds.parse("book:"))
        assertNull(AutoIds.parse(""))
    }
}
