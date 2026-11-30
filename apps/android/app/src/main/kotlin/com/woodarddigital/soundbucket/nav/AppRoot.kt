package com.woodarddigital.soundbucket.nav

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import androidx.navigation.NavDestination.Companion.hasRoute
import androidx.navigation.toRoute
import com.woodarddigital.soundbucket.auth.AfterServer
import com.woodarddigital.soundbucket.common.KitConfirmDialog
import com.woodarddigital.soundbucket.auth.AuthNav
import com.woodarddigital.soundbucket.auth.EnrolScreen
import com.woodarddigital.soundbucket.auth.InviteScreen
import com.woodarddigital.soundbucket.auth.ResetScreen
import com.woodarddigital.soundbucket.auth.LoginScreen
import com.woodarddigital.soundbucket.auth.MfaScreen
import com.woodarddigital.soundbucket.auth.ServerScreen
import com.woodarddigital.soundbucket.auth.SetupScreen
import androidx.compose.ui.graphics.luminance
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.SoundBucketTheme
import com.woodarddigital.soundbucket.core.network.SessionEvent
import com.woodarddigital.soundbucket.shell.ShellHost
import com.woodarddigital.soundbucket.shell.SystemBarsEffect

private fun NavHostController.resetTo(route: Any) = navigate(route) {
    popUpTo(graph.id) { inclusive = true }
    launchSingleTop = true
}

/** After a finished sign-in step: a restricted session goes to enrolment, a full one to home. */
private fun NavHostController.afterSignIn(done: AuthNav.Done) =
    resetTo(if (done.mfaSetupRequired) EnrolRoute else HomeRoute)

@Composable
fun AppRoot(vm: AppViewModel) {
    val theme by vm.theme.collectAsState()
    SoundBucketTheme(theme) {
        val start by vm.startRoute.collectAsState()
        val startRoute = start ?: return@SoundBucketTheme // a blank frame in the window colour while storage is read
        val nav = rememberNavController()

        // 401 -> login; 403 mfa_setup_required -> enrolment. The network layer already cleared the token on 401.
        LaunchedEffect(nav) {
            vm.sessionEvents.collect { e ->
                when (e) {
                    SessionEvent.Unauthorized -> nav.resetTo(LoginRoute(signedOut = true))
                    SessionEvent.MfaSetupRequired -> nav.resetTo(EnrolRoute)
                }
            }
        }
        // An invite link: go to the invite screen (the server it names is already saved).
        val invite by vm.inviteTarget.collectAsState()
        LaunchedEffect(invite) {
            invite?.let {
                vm.consumeInvite()
                nav.navigate(InviteRoute(it)) { launchSingleTop = true }
            }
        }

        // A reset link: go to the set-password screen (the server it names is already saved).
        val reset by vm.resetTarget.collectAsState()
        LaunchedEffect(reset) {
            reset?.let {
                vm.consumeReset()
                nav.navigate(ResetRoute(it)) { launchSingleTop = true }
            }
        }

        // A link for another server: nothing is saved until the person confirms here.
        val prompt by vm.serverPrompt.collectAsState()
        prompt?.let { p ->
            KitConfirmDialog(
                title = "Use this server?",
                text = "This link is for ${p.host}. Use this server?" + (p.error?.let { "\n\n$it" } ?: ""),
                confirmLabel = "Use this server",
                onConfirm = vm::confirmServerPrompt,
                onDismiss = vm::dismissServerPrompt,
            )
        }

        // Icons on the status bar follow what is behind it: the coloured top bar inside the shell, the page elsewhere.
        val entry by nav.currentBackStackEntryAsState()
        val onShell = entry?.destination?.hasRoute<HomeRoute>() == true
        val colors = SbTheme.colors
        SystemBarsEffect(
            darkStatusBar = if (onShell) colors.topbarBg.luminance() < 0.5f else colors.isDark,
            darkNavigationBar = if (onShell) colors.navBg.luminance() < 0.5f else colors.isDark,
        )

        NavHost(nav, startDestination = startRoute) {
            composable<ServerRoute> {
                ServerScreen(onNext = { next ->
                    nav.navigate(if (next == AfterServer.Setup) SetupRoute else LoginRoute()) { popUpTo(ServerRoute) { inclusive = true } }
                })
            }
            composable<LoginRoute> { entry ->
                val route = entry.toRoute<LoginRoute>()
                LoginScreen(
                    signedOut = route.signedOut,
                    passwordReset = route.passwordReset,
                    onNav = { n ->
                        when (n) {
                            is AuthNav.Mfa -> nav.navigate(MfaRoute(n.challenge))
                            is AuthNav.Done -> nav.afterSignIn(n)
                        }
                    },
                    onInvite = { nav.navigate(InviteRoute()) },
                    onChangeServer = { nav.navigate(ServerRoute) },
                )
            }
            composable<MfaRoute> {
                MfaScreen(onBack = { nav.popBackStack() }, onDone = nav::afterSignIn)
            }
            composable<SetupRoute> {
                SetupScreen(onBack = { nav.navigate(ServerRoute) }, onDone = nav::afterSignIn)
            }
            composable<InviteRoute> {
                InviteScreen(onBack = { if (!nav.popBackStack()) nav.resetTo(LoginRoute()) }, onDone = nav::afterSignIn)
            }
            composable<ResetRoute> {
                ResetScreen(
                    onBack = { if (!nav.popBackStack()) nav.resetTo(LoginRoute()) },
                    onDone = { nav.resetTo(LoginRoute(passwordReset = true)) },
                )
            }
            composable<EnrolRoute> {
                EnrolScreen(onFinished = { nav.resetTo(HomeRoute) }, onSignedOut = { nav.resetTo(LoginRoute()) })
            }
            composable<HomeRoute> {
                ShellHost(onEnrol = { nav.resetTo(EnrolRoute) }, onSignedOut = { nav.resetTo(LoginRoute()) })
            }
        }
    }
}
