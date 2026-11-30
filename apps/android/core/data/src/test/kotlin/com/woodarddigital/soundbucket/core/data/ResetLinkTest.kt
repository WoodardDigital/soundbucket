package com.woodarddigital.soundbucket.core.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ResetLinkTest {
    @Test fun httpsLinkCarriesItsServer() {
        assertEquals(ResetLink("abcDEF12_-xyz", "https://sb.example.com"), parseResetLink("https://sb.example.com/reset/abcDEF12_-xyz"))
    }

    @Test fun aPathPrefixAndPortAreKept() {
        assertEquals(ResetLink("abcdefgh1234", "https://h.example:8443/sb"), parseResetLink("https://h.example:8443/sb/reset/abcdefgh1234"))
    }

    @Test fun customSchemeTakesServerFromTheQuery() {
        assertEquals(ResetLink("abcdefgh1234", "https://h.example"), parseResetLink("soundbucket://reset/abcdefgh1234?server=https%3A%2F%2Fh.example"))
        assertEquals(ResetLink("abcdefgh1234", null), parseResetLink("soundbucket://reset/abcdefgh1234"))
        assertEquals(ResetLink("abcdefgh1234", null), parseResetLink("soundbucket://reset/abcdefgh1234?server=javascript:alert(1)"))
    }

    @Test fun otherLinksAreNotResetLinks() {
        assertNull(parseResetLink("https://h.example/invite/abcdefgh1234"))
        assertNull(parseResetLink("soundbucket://invite/abcdefgh1234"))
        assertNull(parseResetLink("https://h.example/reset/"))
        assertNull(parseResetLink("https://h.example/reset/short"))
        assertNull(parseResetLink("https://h.example/reset/has space inside here"))
        assertNull(parseResetLink("abcdefgh1234"))
        assertNull(parseResetLink(""))
        assertNull(parseResetLink(null))
    }
}
