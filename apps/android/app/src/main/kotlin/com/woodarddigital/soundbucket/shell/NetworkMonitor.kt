package com.woodarddigital.soundbucket.shell

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import dagger.Binds
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.distinctUntilChanged

/** Is the device online? True when a default network with internet capability exists (it does not probe the server). */
interface NetworkMonitor {
    val online: Flow<Boolean>
}

/** The platform side of [NetworkMonitor]: a current reading and change notifications. Tests supply a fake. */
interface ConnectivitySource {
    fun isOnline(): Boolean

    /** Starts reporting changes to [onChange]; the returned function stops it. */
    fun register(onChange: (Boolean) -> Unit): () -> Unit
}

@Singleton
class ConnectivityNetworkMonitor @Inject constructor(private val source: ConnectivitySource) : NetworkMonitor {
    override val online: Flow<Boolean> = callbackFlow {
        // Register first, then read, so a change between the two is not lost; the latest value wins.
        val stop = source.register { trySend(it) }
        trySend(source.isOnline())
        awaitClose { stop() }
    }.distinctUntilChanged()
}

/** [ConnectivitySource] on `ConnectivityManager`'s default-network callback (needs ACCESS_NETWORK_STATE). */
class AndroidConnectivitySource(context: Context) : ConnectivitySource {
    private val manager = context.getSystemService(ConnectivityManager::class.java)

    override fun isOnline(): Boolean {
        val network = manager.activeNetwork ?: return false
        return manager.getNetworkCapabilities(network)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
    }

    override fun register(onChange: (Boolean) -> Unit): () -> Unit {
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = onChange(true)

            override fun onLost(network: Network) = onChange(false)

            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) =
                onChange(capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET))
        }
        manager.registerDefaultNetworkCallback(callback)
        return { manager.unregisterNetworkCallback(callback) }
    }
}

@Module
@InstallIn(SingletonComponent::class)
abstract class ConnectivityModule {
    @Binds
    abstract fun monitor(impl: ConnectivityNetworkMonitor): NetworkMonitor

    companion object {
        @Provides
        @Singleton
        fun source(@ApplicationContext context: Context): ConnectivitySource = AndroidConnectivitySource(context)
    }
}
