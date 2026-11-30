package com.woodarddigital.soundbucket.core.player

import android.net.Uri
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class MediaRefTest {
    @Test fun uris() {
        assertEquals("sb://track/t1", MediaRef.Track("t1").uri.toString())
        assertEquals("sb://book/b1/f1", MediaRef.BookFile("b1", "f1").uri.toString())
        assertEquals("sb://episode/e1", MediaRef.Episode("e1").uri.toString())
    }

    @Test fun parseRoundTrips() {
        listOf(MediaRef.Track("t 1"), MediaRef.BookFile("b/1", "f&1"), MediaRef.Episode("e1")).forEach {
            assertEquals(it, MediaRef.parse(it.uri))
        }
    }

    @Test fun parseRejectsOtherThings() {
        assertNull(MediaRef.parse(Uri.parse("https://x/y")))
        assertNull(MediaRef.parse(Uri.parse("sb://book/only-one")))
        assertNull(MediaRef.parse(Uri.parse("sb://nope/1")))
        assertNull(MediaRef.parse(null))
    }

    @Test fun bookLabelIsTheItemUriWithoutFile() {
        assertEquals("b1", MediaRef.bookLabel(Uri.parse("sb://book/b1")))
        assertNull(MediaRef.bookLabel(Uri.parse("sb://book/b1/f1")))
    }
}
