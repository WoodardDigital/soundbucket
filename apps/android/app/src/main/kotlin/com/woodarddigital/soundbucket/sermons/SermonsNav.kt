package com.woodarddigital.soundbucket.sermons

import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import com.woodarddigital.soundbucket.nav.SermonDetail
import com.woodarddigital.soundbucket.nav.Sermons

/** The Sermons tab and sermon detail (own routes: a sermon never opens Book detail). */
fun NavGraphBuilder.sermonsDestination(nav: NavHostController) {
    composable<Sermons> { SermonsScreen(onSermon = { nav.navigate(SermonDetail(it)) }) }
    composable<SermonDetail> { SermonDetailScreen(onBack = { nav.popBackStack() }) }
}
