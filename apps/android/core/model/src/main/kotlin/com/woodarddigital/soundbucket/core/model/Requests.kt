package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

/**
 * `GET /api/requests/config`: whether album requests (Lidarr) exist for this caller. A 404 means the route is not
 * mounted, which clients treat as "requests off". [mode] is `off`, `approval` or `auto`; [remainingToday] is null for
 * admins (exempt).
 */
@Serializable
data class RequestsConfig(
    val enabled: Boolean = false,
    val canRequest: Boolean = false,
    val mode: String = "off",
    val remainingToday: Int? = null,
    val maxOpen: Int = 0,
    val canApprove: Boolean? = null,
)
