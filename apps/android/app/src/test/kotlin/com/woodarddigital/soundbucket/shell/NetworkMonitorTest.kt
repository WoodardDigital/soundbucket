package com.woodarddigital.soundbucket.shell

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** A source the test drives by hand. */
class FakeConnectivitySource(var online: Boolean) : ConnectivitySource {
    private val listeners = mutableListOf<(Boolean) -> Unit>()
    val listenerCount get() = listeners.size

    override fun isOnline() = online

    override fun register(onChange: (Boolean) -> Unit): () -> Unit {
        listeners += onChange
        return { listeners -= onChange }
    }

    fun set(value: Boolean) {
        online = value
        listeners.toList().forEach { it(value) }
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class NetworkMonitorTest {
    @Test fun emitsCurrentThenChangesWithoutRepeats() = runTest(UnconfinedTestDispatcher()) {
        val source = FakeConnectivitySource(online = true)
        val seen = mutableListOf<Boolean>()
        val job = launch { ConnectivityNetworkMonitor(source).online.toList(seen) }
        source.set(true) // duplicate, dropped
        source.set(false)
        source.set(false)
        source.set(true)
        job.cancel()
        assertEquals(listOf(true, false, true), seen)
    }

    @Test fun startsOffline() = runTest(UnconfinedTestDispatcher()) {
        val seen = mutableListOf<Boolean>()
        val job = launch { ConnectivityNetworkMonitor(FakeConnectivitySource(false)).online.toList(seen) }
        job.cancel()
        assertEquals(listOf(false), seen)
    }

    @Test fun unregistersWhenCollectionStops() = runTest(UnconfinedTestDispatcher()) {
        val source = FakeConnectivitySource(true)
        val job = launch { ConnectivityNetworkMonitor(source).online.toList(mutableListOf()) }
        assertEquals(1, source.listenerCount)
        job.cancel()
        assertTrue(source.listenerCount == 0)
    }
}
