package com.woodarddigital.soundbucket.a5

import com.woodarddigital.soundbucket.account.AccountViewModel
import com.woodarddigital.soundbucket.books.FakeNetwork
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.library.roleOf
import com.woodarddigital.soundbucket.library.uploadLibraries
import com.woodarddigital.soundbucket.music.FakeMeRepository
import com.woodarddigital.soundbucket.shell.MainTab
import com.woodarddigital.soundbucket.shell.ShellState
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** Account > Libraries shown: the whole hidden list is sent, and hiding leaves management screens alone. */
class LibrariesShownTest {
    @get:Rule val tmp = TemporaryFolder()
    @get:Rule val main = EagerMainRule()
    private lateinit var t: A5Rig

    private fun lib(id: String, kind: String, role: String = "listener") =
        MeLibrary(id = id, name = "Lib $id", kind = kind, role = role, canDownload = true, canUpload = true)

    @Before fun setUp() {
        val me = MeSnapshot(
            user = A5Rig.user(admin = true),
            libraries = listOf(lib("b", "book")),
            hiddenLibraries = listOf(lib("s", "sermon", "library_admin")),
        )
        t = A5Rig(tmp.newFolder(), FakeMeRepository(me))
        t.route("GET /api/me/sessions", body = """{"sessions":[]}""")
    }

    @After fun tearDown() = t.shutdown()

    private fun vm() = AccountViewModel(t.account, t.rig.auth, t.me, FakeNetwork(true))

    @Test fun hidingSendsTheWholeListAndRefreshesMe() = runBlocking {
        t.route("PATCH /api/me/preferences", body = """{"preferences":{"hiddenLibraries":["s","b"]}}""")
        val vm = vm()
        vm.state.await { it.sessions != null }
        vm.setLibraryShown("b", shown = false)
        vm.state.await { it.message == "Saved." }
        assertEquals("""{"hiddenLibraries":["s","b"]}""", t.requests("PATCH /api/me/preferences").single().body.readUtf8())
    }

    @Test fun showingAgainLeavesTheOthersHidden() = runBlocking {
        t.route("PATCH /api/me/preferences", body = """{"preferences":{}}""")
        val vm = vm()
        vm.state.await { it.sessions != null }
        vm.setLibraryShown("s", shown = true)
        vm.state.await { it.message == "Saved." }
        assertEquals("""{"hiddenLibraries":[]}""", t.requests("PATCH /api/me/preferences").single().body.readUtf8())
    }

    @Test fun aFailedSaveShowsTheErrorAndKeepsTheServersAnswer() = runBlocking {
        t.route("PATCH /api/me/preferences", 500, """{"error":{"code":"internal","message":"x"}}""")
        val vm = vm()
        vm.state.await { it.sessions != null }
        vm.setLibraryShown("b", shown = false)
        val s = vm.state.await { it.shownError != null }
        assertEquals(listOf("b"), s.me.libraries.map { it.id }) // the switch still follows the server: on
        assertEquals(null, s.error) // the password form's banner stays clear
    }

    @Test fun aHiddenLibraryStillCountsForManagement() {
        val me = MeSnapshot(
            user = A5Rig.user(admin = false),
            libraries = listOf(lib("b", "book")),
            hiddenLibraries = listOf(lib("s", "sermon", "library_admin")),
        )
        assertEquals(listOf("b", "s"), uploadLibraries(me).map { it.id })
        assertEquals("Library admin", roleOf(me).label)
    }

    @Test fun theSermonsTabGoesWhenTheLibraryIsHidden() {
        assertFalse(MainTab.Sermons in ShellState(libraries = listOf(lib("b", "book"))).tabs)
        assertTrue(MainTab.Sermons in ShellState(libraries = listOf(lib("b", "book"), lib("s", "sermon"))).tabs)
    }
}
