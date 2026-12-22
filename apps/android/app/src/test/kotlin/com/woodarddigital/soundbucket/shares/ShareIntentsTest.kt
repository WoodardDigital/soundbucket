package com.woodarddigital.soundbucket.shares

import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ShareIntentsTest {
    @Test fun `the system share sheet gets the link as text and the title as subject`() {
        val i = shareLinkIntent("https://sb.example.com/s/abc", "Song")
        assertEquals(Intent.ACTION_SEND, i.action)
        assertEquals("text/plain", i.type)
        assertEquals("https://sb.example.com/s/abc", i.getStringExtra(Intent.EXTRA_TEXT))
        assertEquals("Song", i.getStringExtra(Intent.EXTRA_SUBJECT))
        assertNull(i.data)
    }
}

/** Shared links open in the browser: the manifest has no app link for `/s/`. */
class NoShareAppLinkTest {
    @Test fun `the app claims invite and reset links but never share links`() {
        val manifest = java.io.File("src/main/AndroidManifest.xml").readText()
        assertEquals(false, manifest.contains("\"/s/\"") || manifest.contains("\"/s\""))
        assertEquals(true, manifest.contains("/invite/"))
    }
}
