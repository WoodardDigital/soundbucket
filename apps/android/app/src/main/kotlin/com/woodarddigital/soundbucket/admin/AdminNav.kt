package com.woodarddigital.soundbucket.admin

import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import com.woodarddigital.soundbucket.nav.Admin
import com.woodarddigital.soundbucket.nav.AdminRequests
import com.woodarddigital.soundbucket.requests.AdminRequestsScreen

/** Admin tools, shown only to server admins (the tab itself is hidden for everyone else, and the screen checks again). */
fun NavGraphBuilder.adminDestination(nav: NavHostController, onSignOut: () -> Unit) {
    composable<Admin> { AdminScreen(onOpenQueue = { nav.navigate(AdminRequests) }) }
    composable<AdminRequests> { AdminRequestsScreen(onBack = { nav.popBackStack() }) }
}
