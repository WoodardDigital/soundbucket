package com.woodarddigital.soundbucket.core.network

/** Where an error came from decides some wording ("Wrong username or password" vs "Wrong password"). */
enum class ErrorContext { Login, Mfa, Setup, Invite, Password, Totp, Generic, Passkey }

/** A passkey sign-in the server refused (401 `invalid_credentials`): the same answer for every reason, so one sentence. */
const val PASSKEY_NOT_SET_UP_TEXT = "That passkey isn't set up for this server. Sign in with your password, then add it in Account & security."

private fun minutes(sec: Int?): Int = maxOf(1, Math.ceil((sec ?: 60) / 60.0).toInt())

/** "1 minute" / "15 minutes", rounded up from the `Retry-After` seconds. */
private fun waitText(sec: Int?): String = minutes(sec).let { if (it == 1) "1 minute" else "$it minutes" }

/** User-facing sentence for a failure. The wording matches the web app (`apps/web/src/lib/api/messages.ts`). */
fun Throwable.userMessage(ctx: ErrorContext = ErrorContext.Generic): String {
    val err = this as? ApiException ?: return "Something went wrong. Try again."
    if (err.isNetwork) return "Can't reach the server. Check your connection."
    when (err.status) {
        429 -> return "Too many attempts. Try again in ${waitText(err.retryAfterSec)}."
        413 -> return "That request was too large."
        500, 502, 503, 504 -> return "The server had a problem. Try again in a moment."
    }
    return when (err.code) {
        "invalid_credentials" -> when (ctx) {
            ErrorContext.Login -> "Wrong username or password"
            ErrorContext.Passkey -> PASSKEY_NOT_SET_UP_TEXT
            else -> "Wrong password"
        }
        "invalid_challenge" -> if (ctx == ErrorContext.Passkey) "That took too long. Try again." else "That sign-in expired. Start again."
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
