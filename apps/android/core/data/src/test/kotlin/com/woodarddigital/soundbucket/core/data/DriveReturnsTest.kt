package com.woodarddigital.soundbucket.core.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DriveReturnsTest {
    private var now = 1_000L
    private val returns = DriveReturns { now }
    private val link = "soundbucket://drive/connected?connection=c1&result=pending&confirm=x"

    @Test
    fun theExpectedReturnIsTakenWithinItsTime() {
        returns.expect("c1")
        now += DriveReturns.EXPECT_TTL_MS - 1
        assertTrue(returns.onLink(link))
        assertEquals("c1", returns.take()?.connectionId)
    }

    @Test
    fun aReturnAfterTheExpectationExpiredIsIgnored() {
        returns.expect("c1")
        now += DriveReturns.EXPECT_TTL_MS + 1
        assertTrue(returns.onLink(link)) // still a Drive link: not routed anywhere else
        assertNull(returns.take())
    }

    @Test
    fun otherLinksAreNotDriveReturns() {
        returns.expect("c1")
        assertEquals(false, returns.onLink("soundbucket://invite/abc"))
    }

    private val appLink = "https://sb.example/app/drive/connected?connection=c1&result=pending&confirm=x"

    @Test
    fun theAppLinkFormIsTakenLikeTheCustomSchemeOne() {
        returns.expect("c1")
        assertTrue(returns.onLink(appLink))
        val r = returns.take()!!
        assertEquals("c1", r.connectionId)
        assertEquals("pending", r.result)
        assertEquals("x", r.confirm)
    }

    @Test
    fun theAppLinkFormIsIgnoredForAnotherConnectionOrWhenNothingIsExpected() {
        assertTrue(returns.onLink(appLink)) // nothing expected
        assertNull(returns.take())
        returns.expect("c2")
        assertTrue(returns.onLink(appLink)) // another connection
        assertNull(returns.take())
    }

    @Test
    fun theAppLinkFormExpiresLikeTheOtherOne() {
        returns.expect("c1")
        now += DriveReturns.EXPECT_TTL_MS + 1
        assertTrue(returns.onLink(appLink))
        assertNull(returns.take())
    }

    @Test
    fun aPlainHttpReturnIsNotADriveReturn() {
        returns.expect("c1")
        assertEquals(false, returns.onLink(appLink.replace("https:", "http:")))
        assertNull(returns.take())
    }
}
