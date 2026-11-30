package com.woodarddigital.soundbucket.core.network

/** Where an error came from decides some wording ("Wrong username or password" vs "Wrong password"). */
enum class ErrorContext { Login, Mfa, Setup, Invite, Password, Totp, Generic }

private fun minutes(sec: Int?): Int = maxOf(1, Math.ceil((sec ?: 60) / 60.0).toInt())

/** User-facing sentence for a failure. The wording matches the web app (`apps/web/src/lib/api/messages.ts`). */
fun Throwable.userMessage(ctx: ErrorContext = ErrorContext.Generic): String {
    val err = this as? ApiException ?: return "Something went wrong. Try again."
    if (err.isNetwork) return "Can't reach the server. Check your connection."
    when (err.status) {
        429 -> return "Too many attempts, try again in ${minutes(err.retryAfterSec)} min"
        413 -> return "That request was too large."
        500, 502, 503, 504 -> return "The server had a problem. Try again in a moment."
    }
    return when (err.code) {
        "invalid_credentials" -> if (ctx == ErrorContext.Login) "Wrong username or password" else "Wrong password"
        "invalid_challenge" -> "That sign-in expired. Start again."
        "invalid_code" -> if (ctx == ErrorContext.Mfa) "Wrong code. Try again." else "That code isn't right. Try again."
        "invalid_setup_token" -> "That setup token isn't right."
        "setup_complete" -> "This server is already set up. Sign in instead."
        "invalid_password" -> "Password must be 12 to 256 characters and different from the username."
        "invalid_username" ->
            "Username must be 3 to 32 characters: letters, numbers, dot, dash or underscore."
        "username_taken" -> "That username is taken."
        "invite_not_found", "invite_expired", "invite_revoked", "invite_used_up" ->
            "This invite is no longer valid."
        "totp_already_enabled" -> "Two-factor is already on."
        "no_pending_enrolment" -> "Start again from the password step."
        "mfa_setup_required" -> "Finish setting up two-factor first."
        "unauthorized" -> "You've been signed out. Sign in again."
        "not_found" -> "Not found."
        "invalid_server_url" -> "Enter a web address, such as https://soundbucket.example.com"
        "not_soundbucket_server" -> "That address answered, but it doesn't look like a SoundBucket server."
        "missing_token" -> "The server didn't return a sign-in token. Try again."
        "invalid_request" -> err.message?.takeIf { it.isNotBlank() } ?: "Check the form and try again."
        else -> "Something went wrong. Try again."
    }
}
