package com.woodarddigital.soundbucket.a5

import com.woodarddigital.soundbucket.Rig
import com.woodarddigital.soundbucket.core.data.AccountRepository
import com.woodarddigital.soundbucket.core.data.AdminRepository
import com.woodarddigital.soundbucket.core.data.DriveRepository
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.MeUser
import com.woodarddigital.soundbucket.core.data.RequestsRepository
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.network.buildAccountApi
import com.woodarddigital.soundbucket.core.network.buildAdminApi
import com.woodarddigital.soundbucket.core.network.buildDriveApi
import com.woodarddigital.soundbucket.core.network.buildPasskeyApi
import com.woodarddigital.soundbucket.core.network.buildOkHttpClient
import com.woodarddigital.soundbucket.core.network.buildRequestsApi
import com.woodarddigital.soundbucket.core.network.buildRequestsManageApi
import com.woodarddigital.soundbucket.core.network.buildUploadsApi
import com.woodarddigital.soundbucket.music.FakeMeRepository
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.RecordedRequest

/** The real network stack and the A5 repositories over a MockWebServer that answers by route, whatever order the calls come in. */
class A5Rig(dir: File, val me: FakeMeRepository = FakeMeRepository(admin())) {
    val rig = Rig(dir)
    val client = buildOkHttpClient(rig.tokens, rig.settings, rig.events)
    val account = AccountRepository(buildAccountApi(client), me, rig.settings)
    val admin = AdminRepository(buildAdminApi(client), rig.settings)
    val uploadsApi = buildUploadsApi(client)
    val driveReturns = com.woodarddigital.soundbucket.core.data.DriveReturns()
    val drive = DriveRepository(buildDriveApi(client), uploadsApi, driveReturns)
    val passkeyAuth = FakePasskeyAuthenticator()
    val passkeys = com.woodarddigital.soundbucket.core.data.PasskeyRepository(buildPasskeyApi(client), passkeyAuth, rig.auth, rig.settings)
    val requests = RequestsRepository(buildRequestsApi(client), buildRequestsManageApi(client), com.woodarddigital.soundbucket.core.data.RequestsSeen.InMemory())
    val seen = CopyOnWriteArrayList<RecordedRequest>()
    private val routes = HashMap<String, () -> MockResponse>()

    init {
        rig.server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                seen += request
                val path = request.path.orEmpty()
                return (routes["${request.method} $path"] ?: routes["${request.method} ${path.substringBefore('?')}"])?.invoke()
                    ?: json(404, """{"error":{"code":"not_found","message":"no route"}}""")
            }
        }
    }

    fun route(key: String, code: Int = 200, body: String = "{}") {
        routes[key] = { json(code, body) }
    }

    /** Answers the key's calls with [responses] in turn; the last one repeats. */
    fun routeSequence(key: String, vararg responses: Pair<Int, String>) {
        var n = 0
        routes[key] = { responses[minOf(n++, responses.size - 1)].let { (code, body) -> json(code, body) } }
    }

    fun json(code: Int, body: String) = rig.json(code, body)

    fun requests(key: String): List<RecordedRequest> = seen.filter { "${it.method} ${it.path}".let { p -> p == key || p.substringBefore('?') == key } }

    fun shutdown() = rig.shutdown()

    companion object {
        fun user(admin: Boolean = true, totp: Boolean = false) = MeUser("u1", "alice", "Alice", admin, totp, false)
        fun admin(libs: List<MeLibrary> = emptyList()) = MeSnapshot(user = user(true), libraries = libs)
        fun member(libs: List<MeLibrary> = emptyList()) = MeSnapshot(user = user(false), libraries = libs)
    }
}
