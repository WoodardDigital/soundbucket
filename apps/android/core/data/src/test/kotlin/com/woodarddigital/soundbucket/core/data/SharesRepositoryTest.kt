package com.woodarddigital.soundbucket.core.data

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Test

class SharesRepositoryTest {
    private val base = "https://sb.example.com".toHttpUrl()

    @Test
    fun anAbsoluteLinkIsLeftAlone() {
        assertEquals("https://sb.example.com/s/abc", absoluteShareUrl("https://sb.example.com/s/abc", base))
        assertEquals("http://other.example/s/abc", absoluteShareUrl("http://other.example/s/abc", base))
    }

    @Test
    fun aPathIsResolvedAgainstTheServerTheAppIsSignedInTo() {
        assertEquals("https://sb.example.com/s/abc", absoluteShareUrl("/s/abc", base))
    }

    @Test
    fun aServerUnderAPathPrefixKeepsThePrefix() {
        assertEquals("http://10.0.2.2:3000/sb/s/abc", absoluteShareUrl("/s/abc", "http://10.0.2.2:3000/sb".toHttpUrl()))
        assertEquals("http://10.0.2.2:3000/sb/s/abc", absoluteShareUrl("/s/abc", "http://10.0.2.2:3000/sb/".toHttpUrl()))
    }

    @Test
    fun withNoServerAPathStaysAPath() {
        assertEquals("/s/abc", absoluteShareUrl("/s/abc", null))
    }
}
