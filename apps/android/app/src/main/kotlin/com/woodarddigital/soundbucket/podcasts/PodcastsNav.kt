package com.woodarddigital.soundbucket.podcasts

import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import com.woodarddigital.soundbucket.nav.PodcastDetail
import com.woodarddigital.soundbucket.nav.Podcasts

/** The Podcasts tab and a show's page. */
fun NavGraphBuilder.podcastsDestination(nav: NavHostController) {
    composable<Podcasts> {
        PodcastsScreen(onShow = { id -> nav.navigate(PodcastDetail(id)) })
    }
    composable<PodcastDetail> {
        PodcastDetailScreen(onBack = { nav.popBackStack() })
    }
}
