package com.woodarddigital.soundbucket.upload

import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import com.woodarddigital.soundbucket.nav.Drive
import com.woodarddigital.soundbucket.nav.Upload

/** The Upload screen (opened from the Library tab). */
fun NavGraphBuilder.uploadDestination(nav: NavHostController) {
    composable<Upload> { UploadScreen(onBack = { nav.popBackStack() }, onDrive = { nav.navigate(Drive) }) }
}
