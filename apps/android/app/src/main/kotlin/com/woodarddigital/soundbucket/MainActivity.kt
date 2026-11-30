package com.woodarddigital.soundbucket

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import com.woodarddigital.soundbucket.nav.AppRoot
import com.woodarddigital.soundbucket.nav.AppViewModel
import com.woodarddigital.soundbucket.core.data.DriveReturns
import dagger.hilt.android.AndroidEntryPoint
import javax.inject.Inject

@AndroidEntryPoint
class MainActivity : ComponentActivity() {
    private val appViewModel: AppViewModel by viewModels()

    /** Holds the Google Drive return link (`soundbucket://drive/connected`) until the Drive screen takes it. */
    @Inject lateinit var driveReturns: DriveReturns

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (savedInstanceState == null) onLink(intent?.dataString)
        setContent { AppRoot(appViewModel) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        onLink(intent.dataString)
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
