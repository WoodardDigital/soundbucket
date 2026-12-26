package com.woodarddigital.soundbucket.core.network

import java.io.File
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ServerClockTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private val device = 1_766_000_000_000L
    private var deviceNow = device
    private val clock = ServerClock { deviceNow }
    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient

    @Before
    fun setUp() {
        server = MockWebServer().apply { start() }
        client = OkHttpClient.Builder().addInterceptor(ClockInterceptor(clock)).build()
    }

    @After
    fun tearDown() = server.shutdown()

    private fun httpDate(ms: Long): String =
        DateTimeFormatter.RFC_1123_DATE_TIME.format(Instant.ofEpochMilli(ms).atOffset(ZoneOffset.UTC))

    /** Makes a request whose `Date` header the server set to [date] (null = leave MockWebServer's real one out). */
    private fun call(date: String?, code: Int = 200) {
        server.enqueue(MockResponse().setResponseCode(code).apply { if (date != null) setHeader("Date", date) })
        client.newCall(Request.Builder().url(server.url("/")).build()).execute().close()
    }

    @Test
    fun smallSkewIsIgnored() {
        call(httpDate(device + 90_000))
        assertEquals(0L, clock.offset)
        assertEquals(device, clock.now())
        call(httpDate(device - 119_000))
        assertEquals(0L, clock.offset)
    }

    @Test
    fun largeSkewIsStoredAndApplied() {
        call(httpDate(device + 10 * 60_000))
        assertEquals(600_000L, clock.offset)
        deviceNow += 5_000
        assertEquals(deviceNow + 600_000, clock.now())

        call(httpDate(deviceNow - 3 * 60_000))
        assertEquals(-180_000L, clock.offset)
    }

    @Test
    fun exactlyTwoMinutesIsStillIgnored() {
        call(httpDate(device + 120_000))
        assertEquals(0L, clock.offset)
        call(httpDate(device + 121_000))
        assertEquals(121_000L, clock.offset)
    }

    @Test
    fun offsetResetsWhenTheDeviceClockIsFixed() {
        call(httpDate(device + 10 * 60_000))
        assertEquals(600_000L, clock.offset)
        deviceNow += 10 * 60_000 // the user corrected the device clock
        call(httpDate(deviceNow + 1_000))
        assertEquals(0L, clock.offset)
        assertEquals(deviceNow, clock.now())
    }

    @Test
    fun missingOrGarbageDateChangesNothing() {
        call(httpDate(device + 10 * 60_000))
        server.enqueue(MockResponse().removeHeader("Date"))
        client.newCall(Request.Builder().url(server.url("/")).build()).execute().close()
        call("not a date")
        call("")
        assertEquals(600_000L, clock.offset)
        clock.observeDateHeader(null)
        assertEquals(600_000L, clock.offset)
    }

    @Test
    fun parsesHttpDates() {
        assertEquals(1_445_412_480_000L, ServerClock.parseHttpDate("Wed, 21 Oct 2015 07:28:00 GMT"))
        assertEquals(null, ServerClock.parseHttpDate("yesterday"))
    }

    @Test
    fun installedInTheAppClient() {
        val tokens = DataStoreTokenStore(testDataStore(File(tmp.root, "s.preferences_pb")), testCipher())
        val settings = ClientSettings(testDataStore(File(tmp.root, "c.preferences_pb")))
        kotlinx.coroutines.runBlocking { settings.setServer(normalizeServerUrl(server.url("/").toString())!!) }
        val app = buildOkHttpClient(tokens, settings, SessionEvents(), clock = clock)
        server.enqueue(MockResponse().setHeader("Date", httpDate(device + 30 * 60_000)).setBody("{}"))
        app.newCall(Request.Builder().url("https://$PLACEHOLDER_HOST/api/version").build()).execute().close()
        assertEquals(30 * 60_000L, clock.offset)
    }

    @Test
    fun aDateFromAnotherHostIsIgnored() {
        val other = OkHttpClient.Builder().addInterceptor(ClockInterceptor(clock) { it.port != server.port }).build()
        server.enqueue(MockResponse().setHeader("Date", httpDate(device + 10 * 60_000)))
        other.newCall(Request.Builder().url(server.url("/")).build()).execute().close()
        assertEquals(0L, clock.offset)
        val ours = OkHttpClient.Builder().addInterceptor(ClockInterceptor(clock) { it.port == server.port }).build()
        server.enqueue(MockResponse().setHeader("Date", httpDate(device + 10 * 60_000)))
        ours.newCall(Request.Builder().url(server.url("/")).build()).execute().close()
        assertEquals(600_000L, clock.offset)
    }
}
