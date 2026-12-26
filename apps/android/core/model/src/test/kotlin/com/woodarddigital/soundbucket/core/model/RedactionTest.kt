package com.woodarddigital.soundbucket.core.model

import org.junit.Assert.assertFalse
import org.junit.Test

/** A password or code in a request must never reach a log line or a crash breadcrumb through `toString`. */
class RedactionTest {
    @Test fun requestsThatCarrySecretsPrintNone() {
        val all = listOf(
            StepUpFields(currentPassword = "hunter2", totpCode = "123456"),
            CreateAdminUserRequest("bob", "hunter2", currentPassword = "hunter2", totpCode = "123456"),
            CreateInviteRequest(24, currentPassword = "hunter2", totpCode = "123456"),
            ChangePasswordRequest("hunter2", "hunter2"),
            PasswordRequest("hunter2"),
            RecoveryCodesRequest("hunter2", "123456"),
            TotpDisableRequest("hunter2", "123456"),
            TotpBeginRequest("hunter2"),
            TotpConfirmRequest("123456"),
            LoginRequest("bob", "hunter2"),
            MfaLoginRequest("chal", "123456", "hunter2"),
            SetupRequest("tok", "bob", "hunter2"),
            AcceptInviteRequest("bob", "hunter2"),
            ResetPasswordRequest("hunter2"),
        )
        for (r in all) {
            val text = r.toString()
            assertFalse(text, "hunter2" in text || "123456" in text)
        }
    }
}
