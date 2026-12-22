package com.woodarddigital.soundbucket.nav

import kotlinx.serialization.Serializable

@Serializable object ServerRoute

/** [signedOut] shows "You've been signed out" after a 401; [passwordReset] says the new password was saved. */
@Serializable data class LoginRoute(val signedOut: Boolean = false, val passwordReset: Boolean = false)

@Serializable data class MfaRoute(val challenge: String)

@Serializable object SetupRoute

/** [code] is set when the app was opened from an invite link. */
@Serializable data class InviteRoute(val code: String? = null)

/** Set a new password from a reset link (https `/reset/<token>` or `soundbucket://reset/<token>`). */
@Serializable data class ResetRoute(val token: String)

@Serializable object EnrolRoute

/** The signed-in app: the main shell with its own back stack per tab (see the A1 routes below). */
@Serializable object HomeRoute

/*
 * A1 routes: the destinations inside the main shell. Every route lives here so the tab policy and the deep links have
 * one list. Each feature package registers its own in `<feature>/<Feature>Nav.kt`.
 */

@Serializable object Home

/** The Customize editor for Home: rows, order, sizes and pins. */
@Serializable object HomeCustomize

/** [status] opens the list on a filter: `inprogress` or `finished` (a Home view pin); null is All. */
@Serializable data class Books(val status: String? = null)

@Serializable data class BookDetail(val id: String)

/** The Sermons tab: one list, newest first, with preacher and series filters. Shown only to accounts that can see a sermons library. */
@Serializable object Sermons

/** One sermon. Playback and downloads use the book machinery with this id; a sermon never opens [BookDetail]. */
@Serializable data class SermonDetail(val id: String)

/** [tab] picks the Music sub-view (`albums`, `artists`, `songs`, `playlists`, `genres`); null is the overview. */
@Serializable data class Music(val tab: String? = null)

@Serializable data class Album(val id: String)

@Serializable data class Artist(val id: String)

@Serializable data class Genre(val id: String)

@Serializable object Liked

@Serializable data class Playlist(val id: String)

@Serializable object Podcasts

@Serializable data class PodcastDetail(val id: String)

/** [q] pre-fills the search field. */
@Serializable data class Search(val q: String = "")

@Serializable object Library

@Serializable object Admin

@Serializable object Account

/** My shares: the member's snippet links, opened from Account. */
@Serializable object MyShares

/** The Downloads screen (opened from the Library tab). */
@Serializable object Downloads

/*
 * A5 routes. Upload, Drive, album requests and the approver queue open from the Library tab (the queue from Admin).
 */

/** The upload screen (SAF picker, queue, "Your uploads"). */
@Serializable object Upload

/** Google Drive: status, connections and Drive libraries. */
@Serializable object Drive

/** The Drive connect steps. [connection] resumes with a connection that exists (a reconnect, or a return from the browser). */
@Serializable data class DriveConnect(val connection: String? = null)

/** One Drive library: connection facts, rescans, sharing, disconnect and delete. */
@Serializable data class DriveLibrary(val id: String)

/** My requests (album requests, Lidarr). */
@Serializable object MusicRequests

/** Search and request an album. [q] pre-fills the field. */
@Serializable data class NewMusicRequest(val q: String = "")

/** The approver queue: approve, reject, retry and cancel requests. */
@Serializable object AdminRequests
