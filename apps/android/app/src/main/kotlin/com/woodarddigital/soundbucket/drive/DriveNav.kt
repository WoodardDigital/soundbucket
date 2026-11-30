package com.woodarddigital.soundbucket.drive

import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import com.woodarddigital.soundbucket.nav.Drive
import com.woodarddigital.soundbucket.nav.DriveConnect
import com.woodarddigital.soundbucket.nav.DriveLibrary

/** Google Drive: the home screen, the connect steps and one Drive library. */
fun NavGraphBuilder.driveDestination(nav: NavHostController) {
    composable<Drive> {
        DriveHomeScreen(
            onBack = { nav.popBackStack() },
            onConnect = { nav.navigate(DriveConnect(it)) },
            onOpenLibrary = { nav.navigate(DriveLibrary(it)) },
        )
    }
    composable<DriveConnect> {
        DriveConnectScreen(onBack = { nav.popBackStack() }, onOpenLibrary = { nav.navigate(DriveLibrary(it)) { popUpTo(Drive) } })
    }
    composable<DriveLibrary> {
        DriveLibraryScreen(onBack = { nav.popBackStack() }, onConnect = { nav.navigate(DriveConnect(it)) })
    }
}
