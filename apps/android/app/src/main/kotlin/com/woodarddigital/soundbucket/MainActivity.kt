package com.woodarddigital.soundbucket

import android.content.Intent
import android.nfc.NfcAdapter
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.woodarddigital.soundbucket.nav.AppRoot
import com.woodarddigital.soundbucket.nav.AppViewModel
import com.woodarddigital.soundbucket.nfc.NfcPlayViewModel
import com.woodarddigital.soundbucket.core.data.DriveReturns
import dagger.hilt.android.AndroidEntryPoint
import javax.inject.Inject
import kotlinx.coroutines.launch

@AndroidEntryPoint
class MainActivity : ComponentActivity() {
    private val appViewModel: AppViewModel by viewModels()
    private val nfcPlay: NfcPlayViewModel by viewModels()

    /** Holds the Google Drive return link (`soundbucket://drive/connected`) until the Drive screen takes it. */
    @Inject lateinit var driveReturns: DriveReturns

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (savedInstanceState == null) onIntentLink(intent)
        setContent { AppRoot(appViewModel) }
        // What a tapped play tag has to say ("Sign in to SoundBucket to use this tag"), while the app is on screen.
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                nfcPlay.messages.collect { Toast.makeText(this@MainActivity, it, Toast.LENGTH_LONG).show() }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        onIntentLink(intent)
    }

    private fun onIntentLink(intent: Intent?) {
        if (intent?.action == NfcAdapter.ACTION_NDEF_DISCOVERED) {
            // A play link comes only from this action: never from a web link or another VIEW link. (Another app can still
            // send the action, so the player only does what a tag could: play something in the signed-in library.)
            // Coming back from recents re-delivers the old intent: that is not a new tap.
            val fromHistory = intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
            if (!fromHistory) nfcPlay.onLink(intent.dataString)
            // Forget it, so a recreation or a return from recents does not play it again.
            intent.data = null
            intent.action = Intent.ACTION_MAIN
            return
        }
        onLink(intent?.dataString)
    }

    private fun onLink(link: String?) {
        if (driveReturns.onLink(link)) {
            // The Drive return carries a one-time confirm code: don't keep it in getIntent() (recreation, recents).
            intent?.data = null
        } else {
            appViewModel.onLink(link)
        }
    }
}
