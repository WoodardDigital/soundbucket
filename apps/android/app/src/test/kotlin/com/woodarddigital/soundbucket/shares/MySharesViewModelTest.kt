package com.woodarddigital.soundbucket.shares

import com.woodarddigital.soundbucket.core.data.AdminSharesPage
import com.woodarddigital.soundbucket.core.model.AdminShareOut
import com.woodarddigital.soundbucket.core.network.ApiException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class MySharesViewModelTest {
    private val repo = FakeShares()

    @Before fun setUp() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After fun tearDown() = Dispatchers.resetMain()

    @Test fun `it lists the active links`() = runTest {
        repo.list = mutableListOf(share("a"), share("b"))
        val vm = MySharesViewModel(repo)
        val s = vm.state.value
        assertFalse(s.loading)
        assertEquals(listOf("a", "b"), s.shares.map { it.id })
        assertEquals(30, s.ttlDays)
    }

    @Test fun `revoke removes the row and says so`() = runTest {
        repo.list = mutableListOf(share("a"), share("b"))
        val vm = MySharesViewModel(repo)
        vm.revoke("a")
        assertEquals(listOf("a"), repo.revoked)
        assertEquals(listOf("b"), vm.state.value.shares.map { it.id })
        assertTrue(vm.state.value.message!!.contains("revoked"))
        vm.messageShown()
        assertNull(vm.state.value.message)
    }

    @Test fun `a failed revoke keeps the row`() = runTest {
        repo.list = mutableListOf(share("a"))
        repo.revokeError = ApiException(500, "internal_error", "x")
        val vm = MySharesViewModel(repo)
        vm.revoke("a")
        assertEquals(1, vm.state.value.shares.size)
        assertTrue(vm.state.value.revoking.isEmpty())
        assertTrue(vm.state.value.message!!.contains("Couldn't revoke"))
    }

    @Test fun `offline revoke says sharing needs a connection`() = runTest {
        repo.list = mutableListOf(share("a"))
        repo.revokeError = ApiException.network(java.io.IOException("x"))
        val vm = MySharesViewModel(repo)
        vm.revoke("a")
        assertEquals(ShareText.Offline, vm.state.value.message)
    }

    @Test fun `offline with nothing loaded shows the offline words`() = runTest {
        repo.mineError = ApiException.network(java.io.IOException("x"))
        val vm = MySharesViewModel(repo)
        assertTrue(vm.state.value.offline)
        assertEquals(ShareText.Offline, vm.state.value.error)
        repo.mineError = null
        vm.load()
        assertNull(vm.state.value.error)
    }

    private fun admin(id: String, user: String = "sam") = AdminShareOut(id, "track", "t", "Song", null, 0, 30_000, userId = "u1", username = user)

    @Test fun `admin lists everyone's links and pages on`() = runTest {
        repo.adminPages = mutableListOf(AdminSharesPage(listOf(admin("a")), "c2"), AdminSharesPage(listOf(admin("b", "kim")), null))
        val vm = AdminSharesViewModel(repo)
        assertEquals(listOf("a"), vm.state.value.shares.map { it.id })
        assertEquals("c2", vm.state.value.nextCursor)
        vm.loadMore()
        assertEquals(listOf("a", "b"), vm.state.value.shares.map { it.id })
        assertNull(vm.state.value.nextCursor)
        assertEquals(listOf<String?>(null, "c2"), repo.adminCursors)
        vm.loadMore()
        assertEquals(2, repo.adminCursors.size)
    }

    @Test fun `admin revoke removes the row`() = runTest {
        repo.admin = AdminSharesPage(listOf(admin("a"), admin("b")), null)
        val vm = AdminSharesViewModel(repo)
        vm.revoke("b")
        assertEquals(listOf("b"), repo.revoked)
        assertEquals(listOf("a"), vm.state.value.shares.map { it.id })
    }

    @Test fun `admin load failure is reported`() = runTest {
        repo.adminPages = mutableListOf()
        val failing = object : com.woodarddigital.soundbucket.core.data.SharesRepository by repo {
            override suspend fun adminList(userId: String?, cursor: String?, limit: Int): AdminSharesPage = throw ApiException(403, "admin_required", "x")
        }
        val vm = AdminSharesViewModel(failing)
        assertTrue(vm.state.value.error != null)
    }
}
