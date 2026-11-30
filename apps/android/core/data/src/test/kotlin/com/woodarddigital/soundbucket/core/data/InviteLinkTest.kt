package com.woodarddigital.soundbucket.core.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class InviteLinkTest {
    @Test
    fun httpsLinkFromTheAdminScreen() {
        assertEquals(
            InviteLink("abc123XYZ", "https://sb.example.com"),
            parseInviteLink("https://sb.example.com/invite/abc123XYZ"),
        )
    }

    @Test
    fun httpsLinkKeepsPortAndPathPrefix() {
        assertEquals(
            InviteLink("code-1234", "http://10.0.2.2:3000/sb"),
            parseInviteLink(" http://10.0.2.2:3000/sb/invite/code-1234 "),
        )
    }

    @Test
    fun customSchemeWithAndWithoutServer() {
        assertEquals(InviteLink("abcdef", null), parseInviteLink("soundbucket://invite/abcdef"))
        assertEquals(
            InviteLink("abcdef", "https://music.example.com"),
            parseInviteLink("soundbucket://invite/abcdef?server=https%3A%2F%2Fmusic.example.com"),
        )
    }

    @Test
    fun bareCode() {
        assertEquals(InviteLink("Zx9_-k2LmN", null), parseInviteLink("Zx9_-k2LmN"))
    }

    @Test
    fun rejectsEverythingElse() {
        assertNull(parseInviteLink(null))
        assertNull(parseInviteLink(""))
        assertNull(parseInviteLink("abc"))
        assertNull(parseInviteLink("https://example.com/library"))
        assertNull(parseInviteLink("https://example.com/invite/"))
        assertNull(parseInviteLink("ftp://example.com/invite/abcdef"))
        assertNull(parseInviteLink("soundbucket://other/abcdef"))
        assertNull(parseInviteLink("not a code at all"))
    }
}
