package com.woodarddigital.soundbucket.nav

import com.woodarddigital.soundbucket.Rig
import com.woodarddigital.soundbucket.core.network.asBase
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class DecideLinkServerTest {
    private val saved = "https://sb.example.com"

    @Test fun aLinkWithoutAServerUsesTheSavedOne() {
        assertEquals(LinkDecision.Proceed, decideLinkServer(null, saved, signedIn = false))
        assertEquals(LinkDecision.Proceed, decideLinkServer(null, saved, signedIn = true))
    }

    @Test fun aLinkWithoutAServerAndNoSavedServerIsDropped() {
        assertEquals(LinkDecision.Ignore, decideLinkServer(null, null, signedIn = false))
    }

    @Test fun theSavedServerInAnyFormProceeds() {
        assertEquals(LinkDecision.Proceed, decideLinkServer("https://sb.example.com/", saved, signedIn = false))
        assertEquals(LinkDecision.Proceed, decideLinkServer("https://SB.example.com:443", saved, signedIn = true))
    }

    @Test fun anotherServerNeedsConfirmationWhenSignedOut() {
        assertEquals(LinkDecision.Confirm("https://evil.example"), decideLinkServer("https://evil.example", saved, signedIn = false))
        assertEquals(LinkDecision.Confirm("https://evil.example"), decideLinkServer("https://evil.example", null, signedIn = false))
    }

    @Test fun aSignedInAccountNeverSwitchesServers() {
        assertEquals(LinkDecision.Ignore, decideLinkServer("https://evil.example", saved, signedIn = true))
    }

    @Test fun anUnusableServerIsDropped() {
        assertEquals(LinkDecision.Ignore, decideLinkServer("https://exa mple.com", saved, signedIn = false))
        assertEquals(LinkDecision.Ignore, decideLinkServer("https://u:p@evil.example", saved, signedIn = false))
    }

    @Test fun hostLabelShowsHostPortAndPrefix() {
        assertEquals("sb.example.com", hostLabel("https://sb.example.com"))
        assertEquals("sb.example.com:8443/music", hostLabel("https://sb.example.com:8443/music"))
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class AppViewModelLinkTest {
    @get:Rule val tmp = TemporaryFolder()
    private lateinit var rig: Rig
    private lateinit var other: MockWebServer
    private lateinit var vm: AppViewModel
    private lateinit var otherBase: String

    @Before fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        rig = Rig(tmp.root)
        other = MockWebServer().apply { start() }
        otherBase = other.url("/").toString().trimEnd('/')
        vm = AppViewModel(rig.auth, rig.events)
    }

    @After fun tearDown() {
        rig.shutdown()
        other.shutdown()
        Dispatchers.resetMain()
    }

    private fun saved(): String? = runBlocking { rig.auth.serverUrl.first()?.asBase() }

    private fun awaitPrompt(): ServerLinkPrompt = runBlocking { withTimeout(5_000) { vm.serverPrompt.first { it != null }!! } }

    /** A link that must do nothing: give the (real, IO) store reads time to finish, then check. */
    private fun settle() = Thread.sleep(400)

    private val thisBase get() = rig.server.url("/").toString().trimEnd('/')

    @Test fun anInviteForAnotherServerSavesNothingUntilConfirmed() {
        vm.onLink("soundbucket://invite/CODE123456?server=$otherBase")
        val prompt = awaitPrompt()
        assertEquals(thisBase, saved())
        assertNull(vm.inviteTarget.value)
        assertEquals(otherBase, prompt.server)
        assertEquals(0, other.requestCount)
    }

    @Test fun confirmingSavesTheServerAndOpensTheInvite() {
        other.enqueue(rig.json(200, """{"version":"0.2.0"}"""))
        other.enqueue(rig.json(200, """{"setupRequired":false}"""))
        vm.onLink("soundbucket://invite/CODE123456?server=$otherBase")
        awaitPrompt()
        vm.confirmServerPrompt()
        runBlocking { withTimeout(5_000) { vm.inviteTarget.first { it != null } } }
        assertEquals(otherBase, saved())
        assertEquals("CODE123456", vm.inviteTarget.value)
        assertNull(vm.serverPrompt.value)
    }

    @Test fun decliningKeepsTheSavedServerAndDropsTheLink() {
        vm.onLink("soundbucket://reset/tok_ABCDEFGH12345?server=$otherBase")
        awaitPrompt()
        vm.dismissServerPrompt()
        assertEquals(thisBase, saved())
        assertNull(vm.resetTarget.value)
        assertNull(vm.serverPrompt.value)
    }

    @Test fun aResetWhileSignedInNeverAsksOrSwitches() {
        runBlocking { rig.tokens.save("tok", 1L) }
        vm.onLink("soundbucket://reset/tok_ABCDEFGH12345?server=$otherBase")
        settle()
        assertNull(vm.serverPrompt.value)
        assertNull(vm.resetTarget.value)
        assertEquals(thisBase, saved())
    }

    @Test fun aLinkForTheSavedServerGoesStraightThrough() {
        vm.onLink("soundbucket://reset/tok_ABCDEFGH12345?server=$thisBase")
        runBlocking { withTimeout(5_000) { vm.resetTarget.first { it != null } } }
        assertEquals("tok_ABCDEFGH12345", vm.resetTarget.value)
        assertNull(vm.serverPrompt.value)
    }

    @Test fun withNoSavedServerALinkStillAsksFirst() {
        runBlocking { rig.settings.clearServer() }
        vm.onLink("soundbucket://invite/CODE123456?server=$otherBase")
        awaitPrompt()
        assertNull(runBlocking { rig.auth.serverUrl.first() })
    }

    @Test fun anUnreachableServerStaysUnsaved() {
        other.shutdown()
        vm.onLink("soundbucket://invite/CODE123456?server=$otherBase")
        awaitPrompt()
        vm.confirmServerPrompt()
        runBlocking { withTimeout(5_000) { vm.serverPrompt.first { it?.error != null } } }
        assertEquals(thisBase, saved())
        assertNull(vm.inviteTarget.value)
    }
}
