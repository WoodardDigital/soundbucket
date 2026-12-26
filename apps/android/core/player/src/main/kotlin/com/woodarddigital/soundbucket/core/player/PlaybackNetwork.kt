package com.woodarddigital.soundbucket.core.player

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.distinctUntilChanged

/**
 * Can the player stream right now? When it cannot, a network error waits for the connection to come back instead of
 * spending the retries (and skipping music) in a dead zone.
 */
interface PlaybackNetwork {
    fun online(): Boolean

    /** A network with internet that Android never validated (a LAN-only server): quick retries still make sense. */
    fun unvalidated(): Boolean = false

    /** The current value, then every change. */
    val changes: Flow<Boolean>
}

/** Always online: the old behaviour, for tests that do not care. */
object AlwaysOnline : PlaybackNetwork {
    override fun online() = true
    override val changes: Flow<Boolean> = kotlinx.coroutines.flow.flowOf(true)
}

/**
 * Online means a default network that Android has validated. A phone in a tunnel often keeps its mobile network
 * (with the internet capability) but loses validation, so the internet capability alone would not see the dead zone.
 */
class AndroidPlaybackNetwork(context: Context) : PlaybackNetwork {
    private val manager = context.getSystemService(ConnectivityManager::class.java)

    override fun online(): Boolean {
        val m = manager ?: return true
        val network = m.activeNetwork ?: return false
        return usable(m.getNetworkCapabilities(network))
    }

    override val changes: Flow<Boolean> = callbackFlow {
        val m = manager
        if (m == null) {
            trySend(true)
            awaitClose {}
            return@callbackFlow
        }
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onLost(network: Network) { trySend(false) }

            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                trySend(usable(capabilities))
            }
        }
        // Register first, then read, so a change between the two is not lost.
        m.registerDefaultNetworkCallback(callback)
        trySend(online())
        awaitClose { m.unregisterNetworkCallback(callback) }
    }.distinctUntilChanged()

    override fun unvalidated(): Boolean {
        val m = manager ?: return false
        val caps = m.activeNetwork?.let { m.getNetworkCapabilities(it) } ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) && !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    }

    private fun usable(caps: NetworkCapabilities?): Boolean =
        caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
}
