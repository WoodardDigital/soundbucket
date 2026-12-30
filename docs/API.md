# SoundBucket HTTP API

HTTP API as built in phases 0 to 6: users, sessions, two-factor login, invites, password resets,
library grants, the admin area, audiobook browsing, playback, downloads, progress, bookmarks, sync and library
scans. From phase 3a, music: albums, artists, tracks, search, track streaming and download, playlists and play
history. From phase 4a, podcasts: shows, episodes, feed management, discovery, follows, episode playback, the
enclosure proxy and episode progress. From phase 5a, uploads, storage allowances and user libraries (from
[`POST /api/uploads`](#post-apiuploads)); from phase 6a, Google Drive libraries (from
[`GET /api/drive/status`](#get-apidrivestatus)).

Source of truth: `apps/server/src/http/routes/*.ts`, `apps/server/src/http/server.ts`,
`apps/server/src/http/checks.ts`, `apps/server/src/http/errors.ts`, `apps/server/src/auth/errors.ts`,
`packages/api/src/index.ts`, `packages/api/src/music.ts` and `packages/api/src/podcasts.ts` (the wire types).

## Conventions

- Bodies are JSON. Send `Content-Type: application/json`.
- All timestamps are Unix time in milliseconds.
- Field names are camelCase.
- Every `/api/...` response is sent with `Cache-Control: no-store`, except two image routes that set their own:
  `GET /api/items/:id/cover` and `GET /api/requests/cover` (successful responses only).
- A field marked `?` is optional.
- The "Access" line of each route says who may call it (see below).

## Access levels

| Level | Meaning |
| --- | --- |
| public | No session needed. |
| any session | A signed-in user, with a cookie or a bearer token. Returns 401 `unauthorized` without one. |
| restricted | Allowed in a restricted session, which is a session that must finish two-factor setup first. See "Forced enrolment". Other routes return 403 `mfa_setup_required` in a restricted session. |
| admin | A signed-in user with `isAdmin` set. Non-admins get 403 `admin_required`. |

Routes marked "any session" but not "restricted" also return 403 `mfa_setup_required` in a restricted session.

## Authentication

### Two kinds of session

A session is created at login, setup or invite acceptance. There are two ways to send it back.

- **Web (cookie).** Send `"client": "web"` (the default). The server sets the session cookie.
  The cookie is `HttpOnly`, `SameSite=Lax`, `Path=/`, with no `Domain`. It has `Secure` when
  `SB_COOKIE_SECURE` is true, or when `SB_PUBLIC_URL` starts with `https:` and `SB_COOKIE_SECURE` is
  not set. With `Secure` its name is `__Host-sb_session` (browsers refuse that name from any other
  host, so a service elsewhere under the same parent domain cannot plant one); without it (plain-http
  development) the name is `sb_session`. During the move from the old name the server sets only the
  current one and clears `sb_session` on login, logout and the next request that still carries it.
  With `Secure`, `sb_session` is still read (the prefixed one wins when both are sent) only for a web
  session created before the server first started this version, and only for one idle period
  (`SB_SESSION_IDLE_DAYS`) after that start (recorded once in `app_settings` as
  `legacy_session_cookie_cutover_at`). Any other `sb_session` is ignored and cleared, so a cookie
  planted by another host under the same parent domain neither signs a browser in nor is turned into
  a `__Host-` cookie. Without `Secure`, `sb_session` is the only name and always read. Clients should
  not read the cookie.
- **Device (bearer token).** Send `"client": "device"` and an optional `"deviceName"`. The response
  body has a `token` field. Password login, setup and invites accept `device` from any caller (the
  released Android app depends on it). Passkey sign-in gives a token only for an assertion signed by
  the Android app (`android:apk-key-hash:` origin); see `POST /api/auth/passkey/verify`. It is returned once. Send it on later requests as
  `Authorization: Bearer <token>`. No cookie is set.

If a request has both a bearer token and a cookie, the bearer token wins. A bad bearer token is not
replaced by the cookie. It gives 401.

When `SB_PUBLIC_URL` is https, every response carries `Strict-Transport-Security: max-age=31536000` (no
`includeSubDomains`, no `preload`). An http `SB_PUBLIC_URL` (development) never sends it.

Every response, `/api` byte responses (audio, covers, downloads) included, carries `X-Content-Type-Options: nosniff`.

Sessions slide. Each use moves the idle expiry forward. The default idle limit is 30 days
(`SB_SESSION_IDLE_DAYS`). The absolute limit is 90 days (`SB_SESSION_MAX_DAYS`). Logout ends the
current session. A password change ends the other sessions and the user's connected apps (OAuth/MCP grants). A password reset, a disable, an
admin TOTP reset and a session-wide admin revoke end all of the user's sessions. Details are on each route.

### CSRF

The rule applies to every cookie request with a method other than GET, HEAD or OPTIONS.

- The `Origin` header must match its origin. If there is no `Origin`, the
  `Referer` header is checked instead. A mismatch or a missing header gives 403 `csrf_rejected`.
- A request with neither `Origin` nor `Referer` must send `X-SoundBucket-Client: web`. Otherwise it gives 403 `csrf_rejected`.

Bearer token requests skip this rule. Requests with no cookie skip it too. A browser that still holds
a cookie must pass the rule even on a public route such as `POST /api/auth/login`.

### Login with two-factor (TOTP)

1. `POST /api/auth/login` with the username and password.
2. If two-factor is on for the account, the response is `{"mfaRequired": true, "challenge": "..."}`.
   No session exists yet, and no cookie is set.
3. `POST /api/auth/login/mfa` with `challenge` and exactly one of `code` (a 6-digit TOTP code) or
   `recoveryCode`.
4. On success the response is the normal session response, and the cookie or token is set.

The challenge lasts 5 minutes and allows 5 attempts. After that, or after it expires, the server
returns 401 `invalid_challenge`. A wrong code gives 401 `invalid_code`. A recovery code can be used
once. Each account has 10 recovery codes.

### Forced enrolment

`SB_REQUIRE_TOTP` sets who must have two-factor on. The values are `none`, `admins` and `all`. The
default is `admins`.

If a user must enrol and does not have it on, login returns `"mfaSetupRequired": true`. The session
is then restricted. A restricted session can use only:

- `GET /api/me`. Its `libraries` list is empty.
- `POST /api/auth/logout`.
- `POST /api/me/totp/begin`, `POST /api/me/totp/confirm` and `POST /api/me/totp/disable`.

Every other route returns 403 `mfa_setup_required`.

To finish enrolment:

1. `POST /api/me/totp/begin` with the password. The response has the `secret` and an `otpauthUri`.
   Add the secret to an authenticator app.
2. `POST /api/me/totp/confirm` with a code from the app. The response has ten `recoveryCodes`. They
   are shown once.

Confirming releases the session that did the confirming. Any other restricted sessions of the same
user are ended. A policy change also applies to existing sessions: a user who now needs two-factor
and does not have it is restricted at once.

### Rate limits

All limits are per process and in memory. A restart clears them. Each limit uses a fixed window.

| Scope | Limit | Key | Applies to |
| --- | --- | --- | --- |
| `login_pair` | 10 failed logins per 15 min | client IP and username | `POST /api/auth/login` |
| `login_ip` | 50 failed attempts per 15 min | client IP | login, and failed MFA codes |
| `login_account` | 20 wrong passwords per 10 min | username, any IP (names that do not exist count the same) | `POST /api/auth/login` only. While it lasts, password login for that name answers 429; signed-in sessions, reset links and invites are not affected. Correct passwords do not count. Attempts from a client IP (/64) that has a live session of that user are neither counted nor paused (`login_pair` and `login_ip` still apply); every other caller gets the same 429 whether the name exists, has sessions or not. |
| `login_busy` | 2 password checks at once, 64 waiting, at most 2 of them per client IP | server | `POST /api/auth/login` and every step-up password check: beyond that, 429 with `Retry-After: 1` at once (not counted as a failure) |
| `public_ip` | 20 requests per 15 min. Every request counts, valid or not. | client IP | `POST /api/setup`, `GET /api/invites/:code`, `POST /api/invites/:code/accept`, `POST /api/password-resets/:token` |
| `sensitive` | 10 failed password checks per 15 min | client IP and user | password, TOTP and passkey step-up checks of a signed-in user |
| `sensitive_account` | 20 failed checks per 15 min | user, any IP or session | the same checks: a new address brings no fresh guesses. While it lasts, step-ups of that user answer 429, the right password included. |
| `totp_account` | 10 wrong TOTP codes per 15 min | user, any IP | TOTP checks at login and in `/api/me/totp/*`. Recovery codes do not count here. |
| `radio` | 30 requests per minute | user | `POST /api/music/radio` (phase 8) |
| `share_create` | 20 per hour | user | `POST /api/shares` |
| `share_public` | 120 requests per minute | client IP | `GET /s/:token`, `/s/:token/audio`, `/s/:token/cover` (not the same limit as `public_ip`) |
| `oauth_token` | 60 requests per 15 min | client IP | `POST /oauth/token`, `POST /oauth/revoke` (only with `SB_MCP=on`) |
| `passkey_options` | 60 requests per 15 min. Every request counts. | client IP | `POST /api/auth/passkey/options`, `POST /api/me/passkeys/step-up` |
| `passkey_ip` | 30 failed passkey sign-ins per 15 min | client IP | `POST /api/auth/passkey/verify`. Passkey sign-in never reads or counts `login_pair`, `login_ip` or `login_account`: a password lockout does not block it. |
| `passkey_register` | 10 per hour. Every request counts. | user | `POST /api/me/passkeys/options` |

When a limit is hit, the server returns:

- HTTP status 429.
- A `Retry-After` header, in whole seconds, at least 1.
- The body `{"error": {"code": "rate_limited", "message": "too many attempts; try again later"}}`.

The client IP is the peer address. When `SB_TRUSTED_PROXIES` is set, the forwarded address is used for
proxied requests. The `SB_CLIENT_IP_HEADER` header (for example `cf-connecting-ip`) is read only when the
direct peer is a trusted proxy. For every limit keyed by client IP, an IPv6 address counts as its /64
prefix (one routed /64 is one client); IPv4 addresses count one by one.

Failed logins and failed step-ups are audited, but at most 5 rows per client (or per user) per 15
minutes, and 300 per 15 minutes in each of three classes: `stepup.fail`, failures that name a real
account, and the rest (unknown names, bad ceremonies). A flood of anonymous failures cannot hide the
other two. The next row written for a key carries `details.suppressed`, the number left out. A failed
login for a name that does not exist keeps the typed name only when it looks like a username
(`details.username` is otherwise `"(not a username)"`).

### Step-up for sensitive admin actions

These admin actions take over or hand out accounts, so a signed-in session alone is not enough. The
request body must also carry the caller's own `currentPassword` and, when the caller has two-factor
on, a current `totpCode`; or a `passkey` proof in place of both (see `StepUpFields` in
`packages/api` and "Passkeys" below):

- `POST /api/admin/users/:id/password-reset`
- `POST /api/admin/users/:id/totp-reset`
- `POST /api/admin/users` with `"isAdmin": true`
- `PATCH /api/admin/users/:id` with `"isAdmin": true` for a user who is not an admin yet
- `POST /api/admin/invites` with `"makeAdmin": true`

Answers (all 403; the `error` object also has `factors`: `["password"]` or `["password", "totp"]`, with
`"passkey"` appended when the caller has a passkey that works at this address, meaning a passkey proof
alone is accepted instead):

| Code | Meaning |
| --- | --- |
| `step_up_required` | The fields are missing, or the code is missing for a caller with two-factor on. Ask, then send the same request again with them. Nothing is checked or counted. |
| `step_up_failed` | The password or the code is wrong. Counted like other password re-checks (`sensitive`, `totp_account`) and audited as `stepup.fail`. |
| `invalid_passkey` | A `passkey` proof failed: wrong or someone else's passkey, no user verification, or a ceremony that is unknown, expired, already used or made in another session. Counted like a wrong password (`sensitive`) and audited as `stepup.fail` with `details.factor: "passkey"`. Fetch new step-up options to try again. |
| `self_target_refused` | A password or TOTP reset aimed at the caller's own account. Use `POST /api/me/password` and `POST /api/me/totp/disable` instead. |

A successful step-up is audited as `stepup.ok` (`details.purpose` names the action; `details.factor` is
`"passkey"` for a passkey proof). The MCP admin
tools do not use these routes and are unchanged.

### Passkeys

Passkeys (WebAuthn) are a second way to sign in and to confirm sensitive actions. Hardware security
keys, password-manager passkeys and device passkeys all work. Passwords, TOTP and recovery codes stay
as they are.

- **Where they work.** Only on the host of `SB_PUBLIC_URL` (the relying-party id is its lower-case host
  name; port and path play no part), and only when that URL is `https://` (or `http://localhost`) with
  a domain name, not an IP address. `SB_PASSKEYS=off` turns them off. When they are off, every
  ceremony endpoint answers `404 passkeys_unavailable` (the `error` object has `reason` for signed-in
  admins: `off`, `no_public_url`, `public_url_not_https`, `public_url_is_ip`); listing and removing
  passkeys keep working. Clients read `passkeys` in `GET /api/version` (public) and `GET /api/me`.
- **Android.** The app's origin `android:apk-key-hash:<base64url of the certificate SHA-256>` is
  accepted for each fingerprint in `SB_ANDROID_CERT_SHA256` (and `assetlinks.json` then also grants
  `get_login_creds`). Without fingerprints, assertions made by the app are refused.
- **User verification is always required** (PIN, fingerprint, face or screen lock), at registration,
  sign-in and step-up. Authenticators that cannot verify the user cannot be registered.
- **A passkey sign-in replaces password and TOTP** in one step. `SB_REQUIRE_TOTP` still means TOTP
  enrolment (`mfaSetupRequired` is computed as for a password sign-in).
- **Ceremonies.** Every options endpoint answers `{"ceremony": "...", "publicKey": {...}}`. `publicKey`
  is the standard WebAuthn options JSON (`PublicKeyCredentialRequestOptionsJSON` or
  `...CreationOptionsJSON`; binary fields base64url). Send `ceremony` back with the WebAuthn response
  (the standard `AuthenticationResponseJSON` / `RegistrationResponseJSON`, binary fields base64url).
  A ceremony lives 5 minutes, can be used once (also when the attempt fails) and is tied to its
  purpose; registration and step-up ceremonies are also tied to the user and the session. Each string
  inside `response` may be at most 16 KiB.
- **Limits.** At most 10 passkeys per account. Rate limits `passkey_options`, `passkey_ip`,
  `passkey_register` (see "Rate limits").
- **Step-up.** `passkey: {"ceremony", "response"}` (from `POST /api/me/passkeys/step-up`) is accepted
  in place of the password and the code by every step-up action, `POST /api/me/password`,
  `/api/me/totp/begin`, `/api/me/totp/disable`, `/api/me/recovery-codes`, `POST /api/me/passkeys/options`
  and, for admin scopes, `POST /api/oauth/consent`. A failed proof answers `403 invalid_passkey`.
  Each proof is good for one action.
- **Admin resets** (password-reset link, TOTP reset) do not remove passkeys; admins remove them with
  the routes below. Removing passkeys does not end sessions.
- **Audit.** `passkey.add`, `passkey.rename`, `passkey.remove`, `passkey.counter_regression` (a
  verified assertion whose signature counter went backwards; the sign-in is refused, the passkey
  kept); sign-ins are `login.ok` / `login.fail` with `details.method: "passkey"`. Audit rows and logs
  carry the internal passkey id and its name only, never the credential id, key or challenge.

A passkey as the API shows it (`PasskeyView`):

```json
{"id": "uuid", "name": "Laptop", "createdAt": 1798000000000, "lastUsedAt": null, "synced": true,
 "deviceType": "multi_device", "transports": ["internal", "hybrid"], "usable": true,
 "rpId": "sb.example.com"}
```

`usable` is false for a passkey made for another host name (after a change of `SB_PUBLIC_URL`): it
cannot sign in here and can only be removed.

#### POST /api/auth/passkey/options

- Access: public. Body `{}` (no username: the answer is the same for everyone).
- Response: `200 {"ceremony", "publicKey"}` with `allowCredentials: []`, `userVerification:
  "required"`, `timeout: 120000`.
- Errors: `404 passkeys_unavailable`, `429 rate_limited` (`passkey_options`).

#### POST /api/auth/passkey/verify

- Access: public.
- Body: `ceremony`, `response` (`AuthenticationResponseJSON`), `client` (`web` default, or `device`),
  `deviceName` (optional, devices).
- Response: the session response, exactly as a password sign-in (cookie for `web`, `token` for
  `device`). There is never a TOTP step. `device` is accepted only for an assertion whose signed
  origin is a configured Android app (`android:apk-key-hash:`, from `SB_ANDROID_CERT_SHA256`); from
  the web origin it is refused (a page script must not obtain a bearer token). This differs from
  password login, which still accepts `device` from anyone.
- Ceremonies run in a cross-origin frame (`crossOrigin: true` in the client data, with or without
  `topOrigin`) are refused here and in registration.
- Errors: `401 invalid_challenge` (ceremony unknown, expired or used: fetch new options),
  `401 invalid_credentials` (every other failure: unknown passkey, user handle mismatch, disabled
  user, bad signature, no user verification, wrong origin or host, framed ceremony, counter
  regression, `device` from a non-app origin; the same answer as a wrong password). The account is
  named in the `login.fail` audit row only after the signature verified, `404 passkeys_unavailable`, `429 rate_limited` (`passkey_ip`). Both
  401s count as failures for `passkey_ip`.

#### GET /api/me/passkeys

- Access: any session. Not restricted. Works when passkeys are off.
- Response: `200 {"passkeys": [PasskeyView, ...], "max": 10}`, newest first, unusable ones included.

#### POST /api/me/passkeys/options

- Access: any session. Not restricted.
- Body: the step-up fields (`currentPassword` + `totpCode`, or `passkey`).
- Response: `200 {"ceremony", "publicKey"}` with `residentKey: "required"`, `userVerification:
  "required"`, `attestation: "none"`, no authenticator attachment, algorithms EdDSA, ES256, RS256, and
  the user's own passkeys in `excludeCredentials`.
- Errors: `403 step_up_required` / `step_up_failed` / `invalid_passkey`, `409 passkey_limit`,
  `404 passkeys_unavailable`, `429 rate_limited` (`passkey_register`, `sensitive`).

#### POST /api/me/passkeys

- Access: any session. Not restricted.
- Body: `ceremony`, `response` (`RegistrationResponseJSON`), `name` (optional, trimmed, 1 to 64
  characters, no control characters; default `"Passkey"`).
- Response: `201 {"passkey": PasskeyView}`. Existing sessions stay.
- Errors: `400 invalid_challenge` (ceremony unknown, expired, used, or of another user or session;
  400, not 401, so clients do not read it as signed out), `400 passkey_verification_failed`,
  `409 passkey_exists` (the credential is registered already, to any account), `409 passkey_limit`,
  `404 passkeys_unavailable`.

#### PATCH /api/me/passkeys/:id

- Body `{"name": "..."}`. Response `200 {"passkey": PasskeyView}`. Errors: `404 passkey_not_found`
  (also for someone else's id), `400 invalid_request`.

#### DELETE /api/me/passkeys/:id

- No step-up (the password keeps working). Response `200 {"ok": true}`. Errors: `404 passkey_not_found`.

#### POST /api/me/passkeys/step-up

- Access: any session. Not restricted. Body `{}`.
- Response: `200 {"ceremony", "publicKey"}` with this user's usable passkeys in `allowCredentials`.
  Send the result as `passkey: {"ceremony", "response"}` with the action.
- Errors: `409 no_passkeys`, `404 passkeys_unavailable`, `429 rate_limited` (`passkey_options`).

#### GET /api/admin/users/:id/passkeys

- Access: admin. Response `200 {"passkeys": [PasskeyView, ...]}`. Errors: `404 user_not_found`.

#### DELETE /api/admin/users/:id/passkeys/:passkeyId

- Access: admin. Response `200 {"ok": true}`. Errors: `404 user_not_found`, `404 passkey_not_found`.

#### DELETE /api/admin/users/:id/passkeys

- Access: admin. Removes every passkey of the user. Response `200 {"removed": 2}`.

Admins cannot add a passkey for someone else. The admin user view has `passkeyCount` (every row,
other hosts' included).

### Error shape

Every error has this JSON body:

```json
{ "error": { "code": "invalid_request", "message": "password: password must be at least 12 characters" } }
```

- `code` is a stable string. Clients should branch on it.
- `message` is for people. Its wording may change.

Codes that can come from any route:

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_request` | The body or query failed validation. The message names the first bad field. |
| 400 | `bad_request` | Malformed JSON, or another client error from the framework. |
| 401 | `unauthorized` | No valid session on a route that needs one. |
| 403 | `csrf_rejected` | Cookie request failed the CSRF rule. |
| 403 | `admin_required` | Route is admin only and the caller is not an admin. |
| 403 | `mfa_setup_required` | Restricted session used a route it is not allowed to use. |
| 404 | `not_found` | No such route. |
| 413 | `payload_too_large` | Body too large. |
| 415 | `unsupported_media_type` | Wrong `Content-Type`. |
| 429 | `rate_limited` | Rate limit hit. See `Retry-After`. |
| 500 | `internal_error` | Unexpected failure. The message is always "internal error". |

Codes from the auth service. The status comes from `AUTH_STATUS` in `errors.ts`.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_username` | Username is not 3 to 32 characters of `a-z`, `0-9`, `.`, `_` or `-`. |
| 400 | `invalid_name` | Library name is not 1 to 100 characters. |
| 400 | `invalid_prefix` | Library prefix is empty, starts with `/`, has `.` or `..` parts, or overlaps the backup location. |
| 400 | `invalid_role` | Role is not `listener` or `library_admin`. |
| 400 | `unknown_library` | An invite grant names a library that does not exist. |
| 404 | `user_not_found` | No such user. |
| 404 | `library_not_found` | No such library. |
| 404 | `invalid_invite` | Invite problem raised by the service and mapped to 404. Routes check input first, so clients rarely see it. |
| 409 | `username_taken` | Username already exists. |
| 409 | `name_taken` | A library with this name exists. |
| 409 | `prefix_overlap` | Library prefix overlaps another library's prefix. |
| 409 | `library_in_use` | A podcast library with shows or preserved episodes cannot change its prefix. |
| 400 | `invalid_book_layout` | A legacy `bookLayout` other than `folders` or `sermons`, or `sermons` on a music or podcast library. |
| 400 | `kind_immutable` | A library PATCH (admin or owner, `kind` or the legacy `bookLayout`) would change the library's type. Message: "a library's type is set when it is created; to change it, create a new library of the other type". |
| 409 | `last_admin` | The change would leave no active admin. |
| 409 | `setup_complete` | Setup has already been done. |
| 403 | `invalid_setup_token` | Setup token is wrong. |
| 410 | `invite_expired` | Invite has expired. |
| 410 | `invite_revoked` | Invite was revoked. |
| 410 | `invite_used_up` | Invite has no uses left. |

Other codes that routes raise directly:

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_password` | Password is 12 to 256 characters, or equals the username. |
| 401 | `invalid_credentials` | Login failed. The same message is used for an unknown user, a disabled user and a wrong password. |
| 401 | `invalid_challenge` | Login challenge is unknown, expired, used up, or its user is disabled. |
| 401 | `invalid_code` | Wrong TOTP code at login. |
| 400 | `invalid_code` | Wrong TOTP code during enrolment or recovery-code setup (`/api/me/totp/confirm`). |
| 403 | `invalid_code` | Wrong TOTP code in `/api/me/totp/disable`. |
| 403 | `invalid_credentials` | The password in a signed-in check is wrong. |
| 403 | `totp_required` | Policy requires two-factor, so it cannot be turned off. |
| 409 | `totp_already_enabled` | Two-factor is already on. |
| 409 | `totp_not_enabled` | Two-factor is not on. |
| 409 | `no_pending_enrolment` | No enrolment is in progress. Start with `POST /api/me/totp/begin`. |
| 404 | `invite_not_found` | Invite code is unknown. |
| 404 | `grant_not_found` | No such library grant. |
| 404 | `session_not_found` | No such session of this user. |
| 410 | `invalid_reset_token` | Reset link is invalid, expired or already used. |
| 403 | `download_forbidden` | The library grant does not allow downloads. |
| 429 | `too_many_downloads` | Too many concurrent downloads for this user. See `Retry-After`. |
| 416 | `range_not_satisfiable` | The `Range` is outside the file. |
| 400 | `unsupported_library_kind` | Podcast libraries cannot be scanned. Book, sermon and music libraries can. |
| 404 | `scan_not_found` | No such scan run in this library. |
| 400 | `timestamp_too_old` / `invalid_duration` | Progress or bookmark write refused. |

Codes from the music routes (phase 3a):

| Status | Code | Meaning |
| --- | --- | --- |
| 409 | `name_taken` | You already have a playlist with that name (compared ignoring case). Also used for libraries, see above. |
| 409 | `playlist_limit` | You have `SB_PLAYLIST_MAX_PER_USER` playlists already. |
| 409 | `playlist_full` | The change would put more than `SB_PLAYLIST_MAX_TRACKS` tracks in one playlist. |
| 409 | `order_mismatch` | `PUT /api/playlists/:id/order` did not list exactly the playlist's current entries. Refetch the playlist. |
| 409 | `stale_item` | A track download found the object changed since the scan (the bucket ETag no longer matches). Rescan. |
| 403 | `download_forbidden` | Track download needs `canDownload` on the track's library. Streaming does not. |
| 404 | `not_found` | Unknown or hidden album, artist, track or playlist, or one in a library (or owned by a user) the caller cannot see. Never `403`. |

Codes from liked songs, smart playlists and radio (phase 8a):

| Status | Code | Meaning |
| --- | --- | --- |
| 409 | `likes_full` | The like would put you over `SB_LIKES_MAX` liked songs. A bulk like that does not fit adds nothing. |
| 409 | `smart_playlist` | Add, remove or reorder on a smart playlist. Its tracks come from its rules. |
| 409 | `not_smart_playlist` | `rules` sent for a manual playlist, or `freeze` / `reshuffle` on one. |
| 409 | `not_random` | `reshuffle` on a smart playlist whose sort is not `random`. |
| 400 | `invalid_rules` | A rule names a library you cannot reach, or a stored rule failed validation. A malformed rule body is the usual `400 invalid_request`. |
| 400 | `invalid_cover` | `PATCH /api/playlists/:id` with a `coverAlbumId` that is not an album in your libraries. |
| 429 | `rate_limited` | Radio: more than 30 batches a minute per member (`Retry-After` is set). |

Codes from the podcast routes (phase 4a). Feed URL problems say only that the address is not allowed or not
reachable. They never name a rule or an address.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `wrong_library_kind` | `POST /api/podcasts` named a library that is not a podcast library. |
| 409 | `already_subscribed` | The same feed is already in this library. The error object also carries `podcastId` (see "Add a podcast"). |
| 409 | `bucket_read_only` | The request needs to write to the bucket (preserve, pin, clear) and `SB_S3_READ_ONLY=true`. Nothing was changed. |
| 409 | `drive_read_only` | The same request in a Google Drive podcast library, when `SB_DRIVE_READ_ONLY=true` or the connection is read-only or disconnected. Nothing was changed. |
| 403 | `drive_owner_only` | A write or trash in a Google Drive podcast library by anyone but the library's owner. Server admins are refused too. Message: "Only the person who owns this Google Drive library can change what's saved in it. You can still follow and play." |
| 409 | `audio_not_ready` | `?audio=1` on the fetch route before the audio-only file exists. |
| 409 | `stale_item` | A preserved copy changed in the bucket since it was recorded. Same meaning as for tracks. |
| 422 | `feed_url_invalid` | The address is not a usable URL (syntax, scheme, user name in it, too long). |
| 422 | `feed_url_blocked` | The address, or a redirect target, is refused by the outbound policy. |
| 422 | `feed_unreachable` | DNS, connection, TLS, timeout or an HTTP error status. |
| 422 | `feed_too_large` | The feed is over `SB_PODCAST_MAX_FEED_MB`. |
| 422 | `not_a_feed` | Not an RSS 2.0 feed, or it has a DOCTYPE or entities, or nests too deeply. |
| 422 | `no_playable_episodes` | No item has a usable audio or video enclosure. |
| 422 | `audio_extract_failed` | The audio-only file could not be made. `error.reason` is `unsupported_audio_codec`, `extract_failed` or `not_video`. |
| 429 | `too_many_downloads` | Too many concurrent playback proxy streams (`SB_PODCAST_PROXY_MAX_PER_USER`) or downloads. `Retry-After: 5`. |
| 502 | `upstream_error` | The publisher could not serve the episode. Never carries upstream text. |
| 502 | `search_unavailable` | The discovery service failed. Never carries upstream text. |
| 502 | `delete_failed` | `DELETE /api/podcasts/:id?deletePreserved=1` could not delete a stored copy. Nothing else was changed. |
| 503 | `podcasts_disabled` | `SB_PODCASTS_ENABLED=false`. Management, discovery, refresh and the audio endpoints answer this. |

---

## Health and metrics (`server.ts`)

### GET /healthz

- Access: public. No rate limit.
- Body: none.
- Response: `200 {"status": "ok"}`. Liveness only; nothing else is checked.
- Errors: none.

### GET /api/web-config

- Access: public. `Cache-Control: no-store`.
- Response: `200 {"devNoCache": false}`. `devNoCache` is `true` when the server runs with `SB_DEV_NO_CACHE=true`. The service worker and the page read it to skip app-shell caching and update prompts.

### GET /readyz

- Access: public, but the detail is not. Without a token the body is only `{"status": "ok | degraded | unavailable"}`,
  plus `"failing": ["storage", ...]` (the names of the failed checks, no detail) when a check fails. With
  `Authorization: Bearer <SB_METRICS_TOKEN>` (only possible when that variable is set) the body is the full report below.
- Body: none.
- Response: `200` when `status` is `ok` or `degraded`. `503` when `status` is `unavailable`. The code is the same with
  or without a token.

Full report (token only):

```json
{
  "status": "ok | degraded | unavailable",
  "checks": {
    "db":       { "ok": true, "required": true,  "detail": "database writable" },
    "storage":  { "ok": true, "required": false, "detail": "media bucket reachable" },
    "ffprobe":  { "ok": true, "required": true,  "detail": "..." },
    "backups":  { "ok": true, "required": false, "detail": "newest backup 3.2h old" }
  }
}
```

- `db` and `ffprobe` are required. If either fails, the status is `unavailable` and the code is 503.
- `storage` and `backups` are not required. If either fails, the status is `degraded` and the code is
  still 200.
- `storage` is cached for 30 seconds. `backups` is cached for 60 seconds. Every check has a 5 second
  timeout.
- Errors: none beyond the 503 above.

### GET /metrics

- Access: public, unless `SB_METRICS_TOKEN` is set. Then send `Authorization: Bearer <SB_METRICS_TOKEN>`.
- Body: none.
- Response: `200`, Prometheus text format.
- Errors: `401` with header `WWW-Authenticate: Bearer`. The body is `{"error": "unauthorized"}`, not the
  usual error shape.

Metric names in use include `sb_build_info`, `sb_http_request_duration_seconds`, `sb_auth_logins_total`
(label `outcome`), `sb_auth_rate_limited_total` (label `scope`), `sb_client_errors_total` (label `kind`), `sb_sessions_active`,
`sb_db_size_bytes`, `sb_housekeeping_failures_total`, and the backup and S3 metrics (`sb_backup_*`,
`sb_s3_*`). Default Node.js metrics are also included.

### GET /api/version

- Access: public.
- Response: `200 {"version": "0.1.0", "passkeys": {"available": true, "rpId": "sb.example.com"}}`.
  `passkeys.rpId` is `null` when passkeys are unavailable; older servers send no `passkeys` (treat as
  unavailable). The Node version is not reported.
- Errors: none.

### GET /.well-known/assetlinks.json

Digital Asset Links for the Android app: App Links (invite and reset links open in the app) and
Credential Manager (the app may use this server's passkeys).

- Access: public. Served only when `SB_ANDROID_CERT_SHA256` is set; otherwise `404`. An explicit route, so it works on
  API-only servers too and does not depend on the static web files.
- Response: `200`, `Content-Type: application/json`, `Cache-Control: public, max-age=3600`:

  ```json
  [{"relation": ["delegate_permission/common.handle_all_urls",
                 "delegate_permission/common.get_login_creds"],
    "target": {"namespace": "android_app", "package_name": "com.woodarddigital.soundbucket",
               "sha256_cert_fingerprints": ["AA:BB:...:FF"]}}]
  ```

  The fingerprints are the configured ones, upper-case and colon-separated.

### POST /api/client-errors

The app reports its own failures (a download that failed, a playback error, an uncaught exception) so they show
up in the server log. The report is logged and counted, never stored.

- Access: public, so errors on the login page arrive too. If the request carries a session, the report is
  attributed to that user, and the usual rules for a session apply: a cookie session must pass the CSRF check
  (`Origin`, or `X-SoundBucket-Client: web` when `SB_PUBLIC_URL` is unset). A bearer session needs no extra header.
  Without a session no CSRF check applies.
- Body (`ClientErrorReport` in `packages/api`, no other keys allowed):

  ```json
  {
    "kind": "error | unhandledrejection | download | playback | serviceworker",
    "message": "DataCloneError: could not be cloned",
    "stack": "optional, up to 4000 characters",
    "page": "/albums/abc",
    "appVersion": "1.2.3",
    "context": { "target": "album", "reason": "network" }
  }
  ```

  `message` is 1 to 500 characters. `page` is a path of up to 300 characters. `appVersion` is up to 64.
  `context` is optional: at most 12 keys (key up to 40 characters), each value a string (up to 200 characters), a number, a
  boolean or `null`.
- Limits: the request body may be at most 16384 bytes (`413 payload_too_large`). Rate limit: 30 reports per
  10 minutes per session, or per client IP when signed out. Over the limit gives `429 rate_limited` with
  `Retry-After` (counted in `sb_auth_rate_limited_total{scope="client_errors"}`), and nothing is logged.
- Response: `204`, no body. Accepted reports increment `sb_client_errors_total{kind}`.
- Errors: `400 invalid_request` (bad body), `403 csrf_rejected`, `413 payload_too_large`, `429 rate_limited`.
- Redaction before logging: in `message`, `stack` and string `context` values, any query string or fragment of a URL
  becomes `?…` (so presigned S3 URLs and tokens never reach the log), `Bearer <token>` becomes `Bearer [redacted]`, any
  `X-Amz-…=<value>` leftover becomes `X-Amz-…=[redacted]`, and control characters become spaces (the stack keeps its line
  breaks). `page` keeps only the path.
- Log line: level `warn`, message `client error`, with `clientError` (the sanitized report), `user` (the user id,
  absent when signed out) and `device` (a short label, never the raw User-Agent).

### Request log line

Every request writes one `info` line (`"msg":"request"`; `debug` for `/healthz`, `/readyz` and `/metrics`) with `method`,
`route`, `status`, `ms` and `ip`, plus `user` (the user id of a signed-in request, absent otherwise) and `device` (a label
such as `Android Chrome 130`, `iPhone Safari 26` or `unknown`). When no route matched (`route` is `unmatched`) the line
also has `path`: the URL path without its query string, cut to 200 characters. For `/reset/<token>`, `/invite/<code>`
and `/s/<token>` the last segment is logged as `[redacted]`. See [OPERATIONS.md](OPERATIONS.md#logs).

---

## Setup (`routes/auth.ts`)

### POST /api/setup

Creates the first administrator. Works only while there are no users.

- Access: public. Counts against `public_ip`.
- Body:
  - `token` (string, required). The setup token from the server log or `soundbucket setup-token`.
  - `username` (string, required).
  - `password` (string, required).
  - `displayName` (string, optional, up to 100 characters).
  - `client` (`"web"` or `"device"`, default `"web"`).
  - `deviceName` (string, optional, 1 to 100 characters). Used only when `client` is `device`.
- Response: `201`. The session response (see "Session response" below). The user is an admin.
- Errors: `409 setup_complete`, `403 invalid_setup_token`, `400 invalid_password`, `400 invalid_username`,
  `400 invalid_request`, `429 rate_limited`.

### Session response

Returned by setup, login (without MFA), login with MFA, and invite acceptance:

```json
{
  "user": { "id": "...", "username": "alice", "displayName": "Alice", "isAdmin": false, "totpEnabled": false },
  "mfaSetupRequired": false,
  "expiresAt": 1767225600000,
  "token": "..."
}
```

- `expiresAt` is the absolute expiry.
- `token` is present only for `client: "device"`.
- The cookie is set only for `client: "web"`.

---

## Login and session (`routes/auth.ts`)

### POST /api/auth/login

- Access: public. Counts against `login_pair`, `login_ip` and `login_account`.
- Body:
  - `username` (string, required, 1 to 64 characters).
  - `password` (string, required, 1 to 1024 characters).
  - `client` (`"web"` or `"device"`, default `"web"`).
  - `deviceName` (string, optional, 1 to 100 characters).
- Response, when two-factor is off: `200`, the session response.
- Response, when two-factor is on: `200 {"mfaRequired": true, "challenge": "..."}`. No session yet.
- Errors: `401 invalid_credentials`, `429 rate_limited`, `400 invalid_request`.

A failed login costs the same work for an unknown user, a disabled user and a wrong password.

### POST /api/auth/login/mfa

- Access: public. Counts against `login_ip`, and `totp_account` for TOTP codes.
- Body:
  - `challenge` (string, required). From the login response.
  - `code` (string, 1 to 32 characters). A TOTP code.
  - `recoveryCode` (string, 1 to 64 characters). A recovery code.
  - Send exactly one of `code` or `recoveryCode`.
- Response: `200`, the session response.
- Errors:
  - `401 invalid_challenge`: unknown, expired, used up, or the user is disabled.
  - `401 invalid_code`: wrong code.
  - `429 rate_limited`: scope `login_ip` or `totp_account`.
  - `400 invalid_request`: both fields sent, or neither.

### POST /api/auth/logout

- Access: any session. Allowed in a restricted session.
- Body: none.
- Response: `200 {"ok": true}`. The cookie is cleared. The current session is ended. This also works for
  a bearer token.
- Errors: `401 unauthorized`.

---

## Invites and password resets (`routes/public.ts`)

### GET /api/invites/:code

Checks an invite without using it.

- Access: public. Counts against `public_ip`.
- Path: `code` (the invite code).
- Response: `200 {"valid": true, "expiresAt": 1767225600000}`, or `200 {"valid": false, "expiresAt": null}`.
  It never says why an invite is not valid, and does not show grants or admin status.
- Errors: `429 rate_limited`.

### POST /api/invites/:code/accept

Creates an account from an invite. The invite's library grants are applied. Grants for deleted libraries
are skipped.

- Access: public. Counts against `public_ip`.
- Path: `code`.
- Body:
  - `username` (string, required).
  - `password` (string, required).
  - `displayName` (string, optional, up to 100 characters).
  - `client` (`"web"` or `"device"`, default `"web"`).
  - `deviceName` (string, optional).
- Response: `201`, the session response.
- Errors:
  - `404 invite_not_found`
  - `410 invite_expired`, `410 invite_revoked`, `410 invite_used_up`
  - `400 invalid_password`, `400 invalid_username`, `400 invalid_request`
  - `409 username_taken`
  - `429 rate_limited`

### POST /api/password-resets/:token

Sets a new password from a reset link. Links come from an admin or from `soundbucket user reset-password`.
They last 24 hours and work once. This route does not sign the user in.

- Access: public. Counts against `public_ip`.
- Path: `token`.
- Body:
  - `newPassword` (string, required, 1 to 1024 characters).
- Response: `200 {"ok": true, "passkeysRemaining": 1}`. The user's sessions are ended. `passkeysRemaining` is how many of the user's passkeys can still sign in at this address (0 when passkeys are off); the action does not remove them, so clients suggest reviewing them.
- Errors: `410 invalid_reset_token`, `400 invalid_password`, `400 invalid_request`, `429 rate_limited`.

---

## Signed-in user (`routes/me.ts`)

### GET /api/me

- Access: any session. Restricted allowed.
- Response:

```json
{
  "id": "...",
  "username": "alice",
  "displayName": "Alice",
  "isAdmin": false,
  "totpEnabled": true,
  "mfaSetupRequired": false,
  "playMinSeconds": 30,
  "libraries": [
    { "id": "...", "name": "Audiobooks", "kind": "book", "role": "listener", "canDownload": true }
  ],
  "passkeys": { "available": true, "rpId": "sb.example.com", "origin": "https://sb.example.com",
                "reason": null, "count": 1, "max": 10 }
}
```

- `passkeys`: whether passkeys work on this server (`rpId`, and `origin`, the only web origin where they
  work), how many of this user's passkeys work here (`count`) and the most allowed (`max`). `reason`
  says why they are off, for admins only (`null` otherwise). Absent on older servers.

- `playMinSeconds` is `SB_PLAY_MIN_SECONDS`: a music play counts after `min(playMinSeconds, half the track)` of real
  listening (see `POST /api/plays`). Clients use it so they don't report plays the server would refuse.

- `preferences` holds the account's default views (see `PATCH /api/me/preferences`). It is `{}` until
  the user chooses something. A saved library that is gone, of the wrong kind or no longer accessible
  comes back as `null` (All libraries). So does one the member has hidden (below).
- `libraries` lists the libraries the member listens to: the ones they can reach, minus the ones they hid
  for their own account. `hiddenLibraries` (same item shape as `libraries`, absent on older servers) lists the
  hidden ones they can still reach, for the "Libraries shown" settings and so the upload and Drive screens
  keep working for them. Hiding changes no access right,
  grant or ownership, and nothing other members see. A hidden library is gone from this account's
  listening views (Home, the Books, Music, Sermons and Podcasts sections, search, playlists, streaming and
  download by id, the member MCP tools) and answers `404` there; the library settings, uploads, Drive,
  scans and the Admin pages still reach it (`GET /api/libraries` still lists it). Two things are
  deliberately not covered: podcast feed management (adding a feed, and the show routes that change,
  refresh, pin, hold or delete one, plus the YouTube routes) goes through the listening scope, so it is not
  reachable for a library the caller hid, because feeds are managed from the Podcasts section; and album
  requests (Lidarr) ignore the hide.
- `libraries` is empty while `mfaSetupRequired` is true.
- `kind` is `book`, `sermon`, `music` or `podcast`. A sermons library is `kind: "sermon"` (it was a `book` library with
  `bookLayout: "sermons"` in earlier releases). `bookLayout` is still sent, and is `folders` for every library, so older
  clients that read it keep working. `role` is `listener` or `library_admin`. An admin sees every
  library with role `library_admin`.
- Errors: `401 unauthorized`.

### PATCH /api/me/preferences

Saves the account's default views, so every device opens on the same screens. Partial update: only the keys
sent change. Cookie sessions need the usual CSRF headers.

- Access: any session.
- Body (all keys optional, unknown keys are refused):
  - `homeFilter`: `all`, `books`, `music` or `podcasts`. The chip Home opens on.
  - `booksLibrary`, `musicLibrary`: a library id of that kind the user can access, or `null` for
    All libraries.
  - `musicView`: `overview`, `playlists`, `artists`, `genres` or `songs`. What Music opens on.
  - `theme`: `modern` (default) or `classic`. The look the account uses on every device.
  - `classicScheme`: `light`, `dark` or `system` (default). Only used by the `classic` theme.
  - `musicAutoplay`: `true` (default when absent) or `false`. Start similar music (radio) when an album or playlist ends. The server only stores it; the app acts on it (phase 8b).
  - `hiddenLibraries`: library ids (at most 200) this member hid for their own account; absent or `[]`
    means none. A whole-list replace (send the full list; leave an id out to show it again), duplicates
    are dropped. Ids the member cannot reach (gone, or no longer granted) are dropped silently, so a stale
    screen never makes a save fail; server admins can hide any library. On read, ids
    that are gone or no longer reachable are dropped, and a `booksLibrary` / `musicLibrary` default
    pointing at a hidden library reads as `null`.
- Response: `200 {"preferences": {...}}`, the full stored set as `GET /api/me` would return it.
- Errors:
  - `400 invalid_request`: unknown key or bad value.
  - `400 invalid_library`: the library does not exist or the user cannot access it (not for ids in
    `hiddenLibraries`, which are dropped).
  - `400 invalid_library_kind`: for example a music library given as `booksLibrary`.
  - `401 unauthorized`
- Podcasts have no library switcher, so there is no `podcastsLibrary`.
- Stored as JSON in `users.preferences` (migration `0011_user_preferences`).

### POST /api/me/password

Changes the signed-in user's password. The user's other sessions and all of their connected apps (OAuth/MCP grants)
are ended. The current session stays.

- Access: any session. Not restricted.
- Body:
  - `currentPassword` (string; required unless `passkey` is sent).
  - `newPassword` (string, required).
  - `passkey` (optional): a passkey proof in place of the current password, so a member who forgot it
    but has a passkey can set a new one.
- Response: `200 {"ok": true, "passkeysRemaining": 1}`. `passkeysRemaining` is how many of the user's passkeys can still sign in at this address (0 when passkeys are off); the action does not remove them, so clients suggest reviewing them.
- Errors:
  - `403 step_up_required`: neither `currentPassword` nor `passkey` was sent.
  - `403 invalid_credentials`: current password is wrong.
  - `403 invalid_passkey`
  - `400 invalid_password`
  - `429 rate_limited` (scope `sensitive`)
  - `403 mfa_setup_required`
  - `401 unauthorized`

### POST /api/me/totp/begin

Starts two-factor setup. It stores a pending secret. Nothing turns on until `confirm` succeeds.

- Access: any session. Restricted allowed.
- Body:
  - `password` (string; required unless `passkey` is sent).
  - `passkey` (optional): a passkey proof instead (not available to a restricted session, which
    cannot reach the passkey routes).
- Response: `200 {"secret": "...", "otpauthUri": "otpauth://totp/..."}`. Neither field: `403 step_up_required`;
  a failed passkey proof: `403 invalid_passkey`.
- Errors:
  - `409 totp_already_enabled`
  - `403 invalid_credentials`
  - `429 rate_limited`
  - `401 unauthorized`

### POST /api/me/totp/confirm

Finishes two-factor setup with a code from the app. Turns two-factor on. Returns new recovery codes.

- Access: any session. Restricted allowed.
- Body:
  - `code` (string, required, 1 to 32 characters).
- Response: `200 {"recoveryCodes": ["...", "...", ...]}`. There are 10 codes. They are shown once.
  The session that confirmed is released from restricted mode. Other restricted sessions are ended.
- Errors:
  - `409 no_pending_enrolment`: call `begin` first.
  - `400 invalid_code`
  - `429 rate_limited`
  - `401 unauthorized`

### POST /api/me/totp/disable

Turns two-factor off.

- Access: any session. Restricted allowed.
- Body:
  - `password` (string) and `code` (string, 1 to 32 characters, a current TOTP code); or
  - `passkey`: a passkey proof in place of both.
- Response: `200 {"ok": true, "passkeysRemaining": 1}`. Passkeys are not touched (`passkeysRemaining` as for `POST /api/me/password`). Missing fields: `403 step_up_required`;
  a failed passkey proof: `403 invalid_passkey`.
- Errors:
  - `403 totp_required`: policy requires two-factor.
  - `409 totp_not_enabled`
  - `403 invalid_credentials`
  - `403 invalid_code`
  - `429 rate_limited`

### POST /api/me/recovery-codes

Makes ten new recovery codes. The old codes stop working. Each recovery code stands in for the
authenticator, so the password alone is not enough: a current TOTP code is required too.

- Access: any session. Not restricted.
- Body:
  - `password` (string) and `code` (string, a current TOTP code; optional in the contract, required by
    the server); or
  - `passkey`: a passkey proof in place of both (then `403 invalid_passkey` when it fails).
- Response: `200 {"recoveryCodes": ["...", ...]}`.
- Errors:
  - `409 totp_not_enabled`
  - `403 step_up_required` (`factors: ["password", "totp"]`): `code` is missing. Nothing was checked.
  - `403 invalid_credentials`: wrong password.
  - `403 invalid_code`: wrong code.
  - `429 rate_limited`
  - `403 mfa_setup_required`

### GET /api/me/sessions

Lists the user's sessions.

- Access: any session. Not restricted.
- Response:

```json
{
  "sessions": [
    {
      "id": "...",
      "kind": "web",
      "deviceName": null,
      "userAgent": "Mozilla/5.0 ...",
      "ip": "10.0.0.5",
      "createdAt": 1767139200000,
      "lastSeenAt": 1767225600000,
      "idleExpiresAt": 1769817600000,
      "absoluteExpiresAt": 1775000000000,
      "current": true
    }
  ]
}
```

- `kind` is `web` or `device`. `current` is true for the session that made the request.
- Errors: `403 mfa_setup_required`, `401 unauthorized`.

### DELETE /api/me/sessions/:id

Ends one of the user's own sessions. The id of another user's session returns 404, the same as an
unknown id.

- Access: any session. Not restricted.
- Path: `id` (session id).
- Response: `200 {"ok": true, "passkeysRemaining": 1}` (as for `POST /api/me/password`). If the session ended is the current one, the cookie is cleared.
- Errors: `404 session_not_found`, `403 mfa_setup_required`, `401 unauthorized`.

---

## Libraries (`routes/libraries.ts`)

### GET /api/libraries

Lists the libraries the user can access. The bucket prefix is not returned to users.

- Access: any session. Not restricted.
- Response:

```json
{ "libraries": [ { "id": "...", "name": "Audiobooks", "kind": "book", "role": "library_admin", "canDownload": true, "itemCount": 120, "lastScan": { "at": 1767225600000, "status": "ok" } } ] }
```

- `itemCount` is the number of visible items. For a music library it is the number of visible albums (an album
  is visible when it has at least one visible track). For a podcast library it is the number of shows.
  `lastScan` is present only when `role` is `library_admin`.
- Errors: `403 mfa_setup_required`, `401 unauthorized`.

### GET /api/storage/summary

How large the libraries the caller can reach are. Computed from the `files` table (files not marked missing),
never from a bucket listing: one `GROUP BY library_id`.

- Access: any session.
- Response:

```json
{ "libraries": [ { "id": "...", "name": "Audiobooks", "kind": "book", "bytes": 123456, "itemCount": 120 } ],
  "allowance": { "usedBytes": 0, "maxBytes": 0 }, "totalBytes": 123456 }
```

- `allowance` is the caller's own storage allowance (uploads plus saved podcast episodes of feeds they added);
  `null` for server admins. `totalBytes` (all stored bytes across every library) is present for server admins only.
- Errors: `403 mfa_setup_required`, `401 unauthorized`.

### POST /api/libraries/:id/scan

Starts a background scan of a book, sermon or music library and returns at once. A podcast library is never scanned
(`400 unsupported_library_kind`): feeds are polled instead. Music and sermons libraries use the same schedule,
runs, `full` and `force` as books. A normal scan only re-reads files whose size or ETag changed; `full` is how a sermons library gets
`preachedOn` for sermons scanned before dates existed.

- Access: library admin or server admin (`404` when the caller has no access, `403` for a listener).
- Body: `{ "full"?: boolean, "force"?: boolean }`. `full` re-probes every file (the admin screens' **Full rescan** sends it). `force` bypasses the mass-missing guard.
- Response: `202 { "run": ScanRun, "alreadyRunning": boolean }`. A scan already running for the library is returned, not a new one.
- Audit: `library.scan` with `libraryId`, `runId`, `full`, `force`.
- Errors: `400 unsupported_library_kind`, `404 library_not_found`, `403 forbidden`.

### GET /api/libraries/:id/scans?limit=

- Access: library admin or server admin.
- Response: `{ "runs": [ScanRun], "purgeHolds": [{ "libraryId", "markedAt", "count", "libraryFiles" }] }`, newest first.
  `limit` is 1 to 50, default 10. `purgeHolds` (additive) lists batches of missing files whose purge is held for an
  admin because one run marked a large share of the library missing (see OPERATIONS.md, Scanning).

### POST /api/libraries/:id/scan-hold/release and /cancel

- Access: library admin or server admin. No body. `release` lets the next scan purge the held files; `cancel` keeps
  them (clears their missing flag). Response `{ "files": n, "purgeHolds": [...] }`. Audit `library.scan` with `purgeHold`.

### GET /api/libraries/:id/scans/:runId

- Access: library admin or server admin. Response: one `ScanRun`. `404 scan_not_found`.

```json
{ "id": "...", "libraryId": "...", "trigger": "manual", "full": false, "status": "ok", "startedAt": 1767225600000,
  "finishedAt": 1767225630000, "counts": { "listed": 0, "new": 0, "changed": 0, "unchanged": 0, "missing": 0,
  "purged": 0, "probed": 0, "probeFailed": 0, "relinked": 0, "items": 0 }, "error": null, "warnings": [] }
```

`status` is `running`, `ok`, `failed` or `interrupted`. `relinked` counts books and albums re-linked after a rename
or move. `filesRelinked` (music, may be absent on older runs) counts single music files re-keyed after a rename or
move inside or between albums.
`warnings` has at most 200 entries and never contains a presigned URL.

### GET /api/setup/status

- Access: public. Counts against `public_ip`.
- Response: `{ "setupRequired": boolean }`.

---

## Items (`routes/items.ts`)

All item routes need a session that is not restricted. They are scoped to the caller's libraries in the query. An
item in a library the caller cannot see, or a hidden item (a missing or unreadable file), is `404 not_found`.
`bucket`, `key`, `etag` and `prefix` are never returned.

### GET /api/items

- Query: `kind` (only `book`), `library` (id), `layout` (`books` default: item kind `book` only, so never a sermon; `sermons` and `all` are kept for older clients and select item kind `sermon` (or both), use `/api/sermons`), `q` (search text), `sort` (`added`, `title`, `author`,
  `progress`), `order` (`asc`, `desc`), `status` (`inprogress`, `notstarted`, `finished`), `limit` (1 to 200,
  default 50), `offset`.
- Response: `{ "items": [ItemSummary], "total": number }`.
- `q` becomes prefix matches on alphanumeric words, joined by AND. Text with no letters or digits is `400 invalid_request`.
  Search ranks by relevance unless `sort` is given. The default sort is `added`, newest first.
- `status` and `sort=progress` use the caller's own progress.

```json
{ "id": "...", "libraryId": "...", "kind": "book", "title": "...", "subtitle": null,
  "authors": [{ "id": "...", "name": "..." }], "narrators": [], "series": [{ "id": "...", "name": "...", "sequence": "1" }],
  "durationMs": 0, "coverHash": null, "addedAt": 0,
  "progress": { "positionMs": 0, "durationMs": 0, "isFinished": false, "updatedAt": 0 } }
```

### GET /api/items/:id

`404 not_found` for a sermon (see Sermons below). `ItemSummary` plus `description`, `publishYear`, `language`, `isbn`, `asin`, `files`
(`id, idx, offsetMs, durationMs, size, mime, codec, bitrate, downloadPath`), `chapters` (`idx, startMs, endMs, title`),
`bookmarks` (the caller's, not deleted) and `canDownload`.

### GET /api/home

```json
{ "continueListening": [ItemSummary | EpisodeSummary | SermonHomeCard], "recentlyAdded": [ItemSummary | AlbumSummary],
  "shortcuts": [ { "kind": "book" | "album" | "playlist", "id": "...", "title": "...", "coverHash": null } ],
  "newEpisodes": [EpisodeSummary] }
```

- `continueListening` is the caller's unfinished books (`ItemSummary`) and unfinished episodes with progress
  (`EpisodeSummary`, `kind: "episode"`, see Podcasts below), newest progress first across both, at most 12. It never
  contains an album: music has no progress. A sermon in progress is a `SermonHomeCard` (`kind: "sermon"`: the
  `SermonSummary` fields, see Sermons below), never an `ItemSummary`. Branch on `kind`. A server with no podcast library sends only books, as before.
- `newEpisodes` (phase 4a) is up to 12 episodes of the shows the caller follows that are not finished and not
  started, newest first, published in the last 30 days. It is always present: an empty array when the caller has
  no podcast library or nothing is new. Older clients ignore it.
- `recentlyAdded` is a union of books (`kind: "book"`, `ItemSummary`) and albums (`kind: "album"`,
  `AlbumSummary`, see Music below), newest first across both, at most 20. Clients from before phase 3 only ever
  saw books and keep working. Branch on `kind`.
- `shortcuts` is at most 4 tiles of the caller's most recently touched distinct things: albums and playlists
  from the play contexts of `POST /api/plays` (taken from the caller's newest 2,000 plays; older history is kept,
  just not consulted here), and books from their progress, merged by recency. Anything the caller can no longer
  see is skipped. `coverHash` is `null` for playlists and for items with no cover.

- Hidden episodes: an episode the caller removed from Home (below) is left out of `newEpisodes` for good, and out of
  `continueListening` until its progress is written again after it was hidden (the server received the write after the
  hide time), i.e. the user played it again. Marking an episode played (`PUT /api/progress/episodes/:id` with
  `isFinished: true`) already drops it from both lists; no extra call is needed.

- Bulk mark played/unplayed (the PWA's multi-select) needs no endpoint of its own: it sends one `targetType: "episode"`
  progress entry per episode through `POST /api/sync` (max 200 per call, each scope-checked, unknown or out-of-scope
  ids reported per entry as `not_found`). Played is `isFinished: true` with `positionMs = durationMs`; unplayed is
  `isFinished: false`, `positionMs: 0`. Multi-select "Remove from Home" uses `POST /api/home/hidden-episodes` with all ids.

### GET /api/home rows (customizable Home)

`GET /api/home` also returns `rows`, the member's Home built from their layout (`GET /api/home/layout`). Every field
above is unchanged. Hidden rows are left out; rows come in layout order.

```json
{ "rows": [ { "id": "...", "kind": "continue", "title": "Continue listening", "items": [HomeCard] } ] }
```

`HomeCard` is the existing card of that thing (`ItemSummary`, `EpisodeSummary`, `AlbumSummary`, `PodcastSummary`, ...)
plus `type` (`book`, `podcast`, `album`, `artist`, `playlist`, `library`, `genre`, `liked`, `view`, `episode`, `sermon`),
`id` (`null` for `liked` and `view`), `view` (view cards only), `title`, `subtitle?` (authors, artist, show, "N tracks"),
`coverHash`, `coverId` (id to put in `/api/items/<coverId>/cover`; `null` without a cover) and, for books, sermons and episodes,
`progress` as before with `position` and `duration` (= `positionMs`, `durationMs`) added. Branch on `type`.

A sermon card (`type: "sermon"`, in `continue` rows only; it links to `/sermons/<id>` and its subtitle is the preacher)
is never in `continue_books`, `recently_added` or pins, which hold books only.

Row kinds and default limits: `shortcuts` 8 (`shortcuts` cards use `kind` `book`/`album`/`playlist`/`liked`, as the
legacy tiles), `continue` 12, `continue_books` 6, `continue_podcasts` 6, `new_episodes` 10, `recently_added` 20,
`pinned` (all pins). `limit` (1 to 30) overrides. Default titles: "Jump back in", "Continue listening",
"Continue books", "Continue podcasts", "New episodes", "Recently added", "Pinned". Hidden episodes are honoured.
Pinned cards resolve under the member's normal access (library grants, own playlists, Drive ownership); a pin to
something deleted or not visible is dropped from `items` while the pin stays stored. Genre, artist and playlist cards
carry the same extra fields their list entries do.

### GET /api/home/layout

`{ "layout": HomeLayout, "isDefault": boolean, "updatedAt": number | null }`. Until the member customizes Home this is the
default layout (`shortcuts`, `continue`, `new_episodes`, `recently_added`; `isDefault: true`, `updatedAt: null`).

```ts
type HomeLayout = { version: 1; rows: HomeRow[] };       // max 20 rows
type HomeRow = { id: string /* 1..40 [A-Za-z0-9_-] */; kind: RowKind; title?: string /* 1..60 */;
                 hidden?: boolean; limit?: number /* 1..30 */; pins?: Pin[] /* pinned rows only, max 30 */ };
type Pin = { type: "book"|"podcast"|"album"|"artist"|"playlist"|"library"|"genre"; id: string }
         | { type: "liked" } | { type: "view"; view: View };
type View = "books"|"books_in_progress"|"books_finished"|"podcasts"|"podcasts_latest"
          |"music_albums"|"music_artists"|"music_playlists"|"requests";
```

The same schemas are exported from `@soundbucket/api` (`HomeLayout`, `Pin`, `HomeResponse`).

### PUT /api/home/layout

Body `{ "layout": HomeLayout }`; answers the `GET` shape. Strict: an unknown row kind or pin type, unknown fields, duplicate
row ids, `pins` on a non-pinned row, a limit outside 1..30, more than 20 rows or 30 pins, or a bad id or title is
`400 invalid_layout` (the message names the first problem). Pins to things the member cannot see are stored (access can
change) and never resolved. Last write wins. Same write limit as progress (`429 rate_limited`).

### DELETE /api/home/layout

`204`. Back to the default layout.

### POST /api/home/pins

Body `{ "pin": Pin, "rowId"?: string }`; answers the `GET /api/home/layout` shape. Appends to that pinned row, or without
`rowId` to the first pinned row; with none, a row titled "Pinned" is created at the top. Pinning what is already in the
row changes nothing. Errors: `400 invalid_request` (bad pin), `404 row_not_found` (`rowId` is not a pinned row),
`409 row_full` (30 pins), `409 layout_full` (a new row is needed but there are 20).

### DELETE /api/home/pins

Body `{ "pin": Pin, "rowId"?: string }` (a body on `DELETE`, JSON). Removes the pin from that row, or from every pinned row.
Answers the layout; removing something not pinned is not an error.

### POST /api/home/hidden-episodes

Removes episodes from the caller's Home without marking them played. Body `{ "episodeIds": ["..."] }` (1 to 100 ids,
duplicates ignored). Answers `204`. Re-hiding refreshes the hide time. Ids that do not exist or are outside the
caller's podcast libraries are silently ignored (no error, no row), so nothing leaks. `400` for an empty or
over-long list, `401` when not signed in, `429` under the progress-write limit. Per user: one member's hide never
affects another's Home.

### DELETE /api/home/hidden-episodes/:episodeId

Undo. Answers `204`, also when the episode was not hidden (idempotent).

### GET /api/items/:id/cover?size=thumb|full&v=<hash>

- Returns the JPEG (`size` default `thumb`). `404` if there is no cover. `:id` can be a book, an album or a podcast
  id; an album's cover comes from a `cover.jpg`-style file in its folder, an embedded picture, or (with enrichment on)
  the Cover Art Archive, and a podcast's cover comes from its feed.
- This is the one `/api` route that is cached: `Cache-Control: private, max-age=31536000, immutable`, with an `ETag`
  and `If-None-Match` support. Pass `v=<coverHash>` so a new cover is a new URL.

### GET /api/items/:id/bookmarks

`{ "bookmarks": [Bookmark] }`.

---

## Sermons (`routes/sermons.ts`)

Sermons are their own section, separate from Books. A sermon is an item of kind `sermon` (one audio file) in a library of
kind `sermon`; its `preacher` is the stored author and its `series` the book's series. Every route needs a
session and is scoped to the sermons libraries the caller can reach: a sermon in another library, a book id or an unknown
id is `404 not_found`. Streaming, downloads, bookmarks and progress writes keep using the item routes with the sermon's
id (`GET /api/items/:id/stream`, `.../files/:fileId/download`, `.../cover`, `PUT /api/progress/books/:itemId`,
`POST /api/sync`). `GET /api/items/:id` and `GET /api/items` never return a sermon. Scans fill `preachedOn` for sermons only
(file name `1985-03-10`, `1985.03.10` or `03-10-1985`; else a `date` / `recording_date` / `TDRC` tag; else a bare year from
the file name (`(1985)`, `1985`), a year-only date tag or the `year` tag; unparseable values stay `null`).

```json
SermonSummary = { "id": "...", "libraryId": "...", "title": "...",
  "preacher": { "id": "...", "name": "..." } | null,
  "series": { "id": "...", "name": "...", "position": 2 | null } | null,
  "preachedOn": "1985-03-10" | "1985-03" | "1985" | null,
  "durationMs": 0 | null, "coverUrl": "/api/items/<id>/cover?v=<hash>" | null, "coverHash": "..." | null,
  "progress": { "positionMs": 0, "durationMs": 0, "played": false, "updatedAt": 0 } | null,
  "addedAt": 0 }
SermonDetail = SermonSummary + { "canDownload": boolean, "files": [ItemFile] }   // files as in GET /api/items/:id
```

`progress` is the caller's own. `coverHash` is an addition to the contract (the web cover component keys on it).

### GET /api/sermons

- Query: `preacher` (a preacher id from `facets`), `series` (a series id from `facets`), `q` (search text: title, preacher,
  series; no letters or digits is `400 invalid_request`), `status` (`all` default, `unplayed`, `inprogress`, `played`),
  `sort` (`newest` default, `oldest`, `title`), `limit` (1 to 200, default 50), `offset`.
- Response: `{ "items": [SermonSummary], "total": number, "facets": { "preachers": [{ "id", "name", "count" }],
  "series": [{ "id", "name", "preacherId", "count" }] } }`.
- `newest` orders by `preachedOn` descending (a full date beats a bare year of the same year), then `addedAt`;
  sermons without a date come last. `oldest` is the mirror. `unplayed` is no progress or position 0 and not finished;
  `inprogress` is position above 0 and not finished; `played` is finished.
- Facets cover the caller's sermons libraries and ignore `q`, `status`, `preacher` and `series`, except that `preacher`
  narrows the series list. Preachers are sorted by name, series by name. `preacherId` of a series is the preacher with
  most of its sermons (`null` when none has a preacher).

### GET /api/sermons/:id

`SermonDetail`. `404 not_found` when the id is not a sermon the caller can reach.

### POST /api/sermons/:id/played

Body `{ "played": boolean }` (`400 invalid_request` otherwise). Writes the caller's book progress and answers the new
`SermonProgress` (`{ positionMs, durationMs, played, updatedAt }`). Played: `positionMs = durationMs`, finished. Unplayed:
position 0, not finished. Last write wins like any progress write (stamped after the newest existing write); no play
history is recorded. Rate-limited like progress writes (`429`).

## Playback and downloads (`routes/playback.ts`)

### GET /api/items/:id/stream

- Access: listener or above on the item's library. Does not need `canDownload`.
- Response: `{ "expiresAt": ms, "files": [ { "fileId", "idx", "url", "offsetMs", "durationMs", "mime" } ] }`. Each `url` is a
  presigned bucket GET. It is the only place a presigned URL appears. Ask again when `expiresAt` is near.

### GET /api/items/:id/files/:fileId/download

- Access: listener with `canDownload` on the library, else `403 download_forbidden`.
- Streams the file through the server. Supports one `Range` (`a-b`, `a-`, `-n`) with `206`, `416` with
  `Content-Range: bytes */size`, `If-Range` with the strong `ETag`. A multi-range or malformed `Range` is ignored.
  Always sends `Accept-Ranges`, `Content-Length`, `ETag`, `Content-Type` and `Content-Disposition: attachment`.
  `Cache-Control: no-store`.
- At most `SB_DOWNLOAD_MAX_PER_USER` at once, else `429 too_many_downloads` with `Retry-After: 5`.
- `?bg=1` marks a Background Fetch request from the web app. It is counted against `SB_DOWNLOAD_MAX_BG_PER_USER`
  instead. The route needs only the session cookie (no custom header), because the browser sends these requests.

---

## Progress, bookmarks and sync (`routes/progress.ts`)

Writes are limited to 120 a minute per session (`429 rate_limited`). All writes are last write wins on the client
time: a write applies only if its `clientUpdatedAt` is strictly newer than the stored one. A stale write still
returns `200` with the winning row. A client time more than 5 minutes ahead is clamped to server time, and older than a year is
`400 timestamp_too_old`.

### PUT /api/progress/books/:itemId

- Body: `{ positionMs, durationMs, isFinished, clientUpdatedAt, deviceId, listenedMs?, streamed? }`. `durationMs` must be above 0
  (`400 invalid_duration`). The position is clamped to the duration.
- `streamed` (boolean, optional) says whether the client streamed what it played (`true`) or played a downloaded
  offline copy (`false`). Missing means `true`, so old clients keep working. It only feeds the admin bandwidth
  estimate (see `GET /api/admin/usage`); it changes nothing else and is not stored.
- Response: `200 { "applied": boolean, "progress": Progress }`. `listenedMs` (capped at 6 hours) adds a play history row
  even when the write loses.
- Errors: `404 not_found`.

### DELETE /api/items/:id/progress

"Mark as not started" (books). `204`, also when the book had no progress (idempotent). Resets the caller's progress for
that book to the beginning: `positionMs: 0`, `isFinished: false`, `finishedAt: null`. The book then no longer appears
in Continue listening (which needs `positionMs > 0` and not finished), and `status=notstarted` lists it. Bookmarks and
play history are kept. Same write limit as the other progress writes. `404 not_found` for a book the caller cannot see.

Change feed: the progress feed has no separate tombstone. The reset **is** the row: it stays in `progress` with a fresh
`clientUpdatedAt` (strictly newer than the old one) and a fresh `serverUpdatedAt`, so `GET /api/progress?updatedSince=`
and `POST /api/sync` deliver it to every device like any newer write. A device applies it by the normal last-write-wins
rule (position 0, not finished, `clientUpdatedAt` newer than its own copy), and an offline write that predates the
reset loses. Clients treat a `positionMs: 0, isFinished: false` book as not started.

### PUT /api/progress/episodes/:id

Phase 4a. The same body, response, clamps, limiter and last-write-wins rule as the book route, for an episode id.
Mark played is a write with `isFinished: true`. Mark unplayed is `isFinished: false` with `positionMs: 0`.

- Body: `{ positionMs, durationMs, isFinished, clientUpdatedAt, deviceId, listenedMs?, streamed? }` (`streamed` as on the
  book route). `durationMs` must be above 0
  (`400 invalid_duration`): the player knows the real length even when the feed did not. `listenedMs` adds a play
  history row with the target type `episode`.
- Response: `200 { "applied": boolean, "progress": Progress }`.
- Errors: `404 not_found` (unknown episode, or one in a library the caller cannot see), `400 invalid_duration`,
  `400 timestamp_too_old`, `429 rate_limited`.
- Progress survives the removal of a show.

### GET /api/progress?updatedSince=<ms>

`{ "progress": [ { targetType, targetId, positionMs, durationMs, isFinished, finishedAt, clientUpdatedAt, serverUpdatedAt } ] }` for items the
caller can still see. `targetType` is `book` or, from phase 4a, `episode` (rows of episodes the caller can still see).
With `updatedSince`, only rows the server wrote after that time.

`serverUpdatedAt` (ms) is the server time of the last applied write. Every response that returns a progress row
(`GET /api/progress`, both `PUT` routes, and the `progress` results of `POST /api/sync`) includes it, so a client can
advance its `updatedSince` cursor on server time instead of its own clock. A stale write returns the winning row with
its original `serverUpdatedAt`.

### GET /api/bookmarks?updatedSince=<ms>

Pull for the native client. Any session, no rate limit (reads are not under the progress write limiter).
`{ "bookmarks": [ { id, itemId, positionMs, note, createdAt, updatedAt, deletedAt, serverUpdatedAt } ] }`, ordered by
`serverUpdatedAt` then id. Only the caller's own bookmarks on items the caller can still see (the same rule as
`GET /api/items/:id/bookmarks`). `deletedAt` is `null` or the client time of the tombstone.

- Without `updatedSince`: every live (non-deleted) bookmark.
- With `updatedSince`: rows whose `serverUpdatedAt` is greater than it, **including tombstones** (`deletedAt` set).
- `serverUpdatedAt` is the server time of the last insert, update or tombstone (PUT, DELETE and `POST /api/sync`). A stale
  write or delete that loses last write wins changes nothing and does not move it. Rows from before migration `0021` are
  backfilled from `updatedAt`.
- Rows written in the same millisecond as a pull can be missed by a strict `>` cursor: pull with a small overlap
  (for example `updatedSince = lastServerUpdatedAt - 1000`). Rows are idempotent.
- No tombstone is written when a library is purged or access to an item is lost: those bookmarks just stop appearing.
  A client drops local bookmarks of items it can no longer see, and does a full pull (no `updatedSince`) after its
  libraries change.
- Errors: `400 invalid_request` for a bad `updatedSince`.

### PUT /api/bookmarks/:id

- `:id` is a client-generated UUID. Body: `{ itemId, positionMs, note?, clientUpdatedAt }` (`note` up to 500 characters).
- Response: `200 { "applied": boolean, "bookmark": Bookmark }`. Ids are per user: another user's bookmark with the same id is never touched.

### DELETE /api/bookmarks/:id?clientUpdatedAt=<ms>

Tombstones the bookmark with the same last-write-wins rule. `204` always, also for an unknown id.

### POST /api/sync

Batch version for offline queues.

- Body: `{ "progress": [PUT body + itemId + targetType?], "bookmarks": [ { "op": "upsert", "id", "itemId", "positionMs", "note?", "clientUpdatedAt" } | { "op": "delete", "id", "clientUpdatedAt" } ], "plays": [PlayBody] }`.
  Each list has up to 200 entries and defaults to empty. `PlayBody` is the `POST /api/plays` body (see Music below).
  Progress entries and plays take the optional `streamed` flag like the single routes.
  `targetType` (`"book"` or `"episode"`, default `"book"`) says what `itemId` is, so a queue can mix books and episodes.
- Response: `{ "progress": [ { itemId, targetType, applied, progress|null, error|null } ], "bookmarks": [ { id, applied, bookmark|null, error|null } ], "plays": [ { clientId, recorded, error|null } ] }`.
  Each progress result echoes the `targetType` of its entry.
  One bad entry never fails the others: `error` is `{ "code": "not_found" | "invalid_duration" | "timestamp_too_old" }` for
  progress and bookmarks, and `{ "code": "not_found" | "invalid_request" }` for plays. Replaying the same body is safe: a
  repeated play has `recorded: false`.

`Bookmark` is `{ id, itemId, positionMs, note, createdAt, updatedAt }` (unchanged). `GET /api/bookmarks` rows add
`deletedAt` and `serverUpdatedAt`.

---

## Music (`routes/music.ts`, `routes/playlists.ts`)

Phase 3a. Music libraries (`kind: "music"`) hold albums, artists and tracks. An album is an `items` row, so
`GET /api/items/:id/cover` serves its cover.

Rules for every route in this section:

- A session that is not restricted is needed. Results are scoped to the caller's accessible **music** libraries in
  the query. Something in a library the caller cannot see, or a hidden album, artist or track, is
  `404 not_found`, never `403`. Playlists are scoped to their owner the same way: another user's playlist is `404`.
- A `library` filter that is unknown or inaccessible (or not a music library) is `404 not_found`.
- A track is visible when its file is present and was probed successfully. An album is visible when it has at least
  one visible track. Track counts and durations are computed over visible tracks only.
- `bucket`, `key`, `etag` and `prefix` are never returned. Music has no progress: no route in this section reads or
  writes a `progress` row.
- Lists take `limit` (1 to 200, default 50) and `offset`, and return `{ <items-key>, "total" }`.
- `q` is turned into prefix matches on alphanumeric words, joined by AND. Text with no letters or digits is
  `400 invalid_request`.

Types:

```json
ArtistRef     { "id": "...", "name": "Chopin" }
AlbumSummary  { "kind": "album", "id": "...", "libraryId": "...", "title": "Nocturnes", "albumArtist": ArtistRef,
                "year": 1965, "type": "album", "trackCount": 21, "durationMs": 0, "coverHash": null, "addedAt": 0 }
TrackSummary  { "id": "...", "albumId": "...", "albumTitle": "Nocturnes", "libraryId": "...", "disc": 1, "number": 1,
                "title": "...", "artists": [ArtistRef], "albumArtist": ArtistRef, "durationMs": 0, "size": 0,
                "mime": "audio/flac", "coverHash": null, "canDownload": true }
AlbumDetail   AlbumSummary + { "discCount": 1, "sizeBytes": 0, "canDownload": true, "tracks": [TrackSummary] }
ArtistSummary { "id": "...", "libraryId": "...", "name": "...", "albumCount": 0, "trackCount": 0,
                "coverAlbumId"?: string | null, "coverHash"?: string | null }
              (coverAlbumId/coverHash: the artist's picture is the cover of one of their albums: the newest
              visible album they are album artist of that has art (undated last), else one they appear on;
              both null when none. Fetch it with `GET /api/items/{coverAlbumId}/cover?size=thumb&v={coverHash}`.)
ArtistDetail  { "artist": ArtistSummary, "albums": [AlbumSummary], "appearsOn": [AlbumSummary] }
PlaylistSummary { "id": "...", "name": "...", "kind": "manual" | "smart" | "liked", "trackCount": 0, "durationMs": 0, "updatedAt": 0, "containsTrack"?: boolean,
                  "coverAlbumId"?: string | null, "coverHash"?: string | null }
PlaylistDetail  PlaylistSummary + { "createdAt": 0, "unavailableCount": 0, "unavailableIds": ["..."], "tracks": [TrackSummary], "rules"?: SmartRules, "contentHash"?: "...", "tagPlay"?: boolean }
```

- `type` is `album`, `compilation`, `single`, `ep` or `other`. A scan sets `compilation` or leaves it as `album`;
  MusicBrainz enrichment (if on) can fill the rest. `year` is `null` when unknown.
- `AlbumDetail.tracks` is in play order: by disc and number, unnumbered tracks last, then by file name.
- `coverHash` is the hash for `GET /api/items/:albumId/cover?v=<hash>`. A track's `coverHash` is its album's.
- A playlist's `coverAlbumId` is the album chosen as its cover (no foreign key: it survives a rescan or purge).
  `coverHash` is that album's cover hash only while the album is in the caller's libraries and has art, else `null`
  (the client then draws the plain tile). The home `recent` playlist tiles carry both.
- `canDownload` comes from the caller's grant on the track's own library, so in a playlist it can differ per track.
- `AlbumSummary.durationMs`, `trackCount`, `discCount` and `sizeBytes` count visible tracks only.
- Genres: `TrackSummary.genres` is `[{ id, name }]` in tag order (empty for an untagged track; the field is optional
  on the wire so older servers and cached copies still parse). `AlbumDetail.genres` is every genre of the album's
  visible tracks, the one on most tracks first. `id` is the id used by `/api/music/genres/:id`. A track's genres
  come from its file tags; when the file has none and MusicBrainz enrichment is on, from the album's MusicBrainz
  genres (release group, else artist, at most 5).

### GET /api/albums

- Query: `library` (id), `artist` (an artist id, matches the **album artist**), `q`, `sort` (`added`, `title`,
  `artist`, `year`), `order` (`asc`, `desc`), `limit`, `offset`.
- Response: `{ "albums": [AlbumSummary], "total": number }`. The default sort is `added`, newest first. `sort=artist`
  orders by the album artist's sort name, then year, then title.
- Errors: `400 invalid_request`, `404 not_found` (library).

### GET /api/albums/:id

- Response: `AlbumDetail`.
- Errors: `404 not_found`.

### GET /api/artists

- Query: `library`, `q`, `limit`, `offset`.
- Response: `{ "artists": [ArtistSummary], "total": number }`, by sort name. `Various Artists` is an artist like any
  other. Artists belong to one library: the same name in two libraries is two artists.
- Errors: `400 invalid_request`, `404 not_found` (library).

### GET /api/artists/:id

- Response: `ArtistDetail`. `albums` are albums whose album artist is this artist (by year, then title). `appearsOn`
  are albums where the artist is a track artist but not the album artist (by title).
- Errors: `404 not_found`.

### GET /api/music/genres

- Query: `library` (id, optional).
- Response: `{ "genres": [GenreSummary] }` with `GenreSummary` = `{ id, libraryId, name, albumCount, trackCount }`,
  sorted by name (case and accents ignored). Counts are of visible tracks, and an album counts once for a genre
  however many of its tracks carry it. A genre with no visible track is left out.
- Genres belong to one library: the same name in two libraries is two genres. Only libraries the caller can reach
  are included, so a user with no music library gets `{ "genres": [] }`.
- Errors: `404 not_found` (library the caller cannot reach).

### GET /api/music/genres/:id

- Query: `limit` (1 to 200, default 50), `offset`: they page the songs only.
- Response: `{ "genre": GenreSummary, "albums": [AlbumSummary], "tracks": [TrackSummary], "total": number }`.
  `albums` is every album that has a visible track in the genre (by album artist's sort name, then title), the same
  on every page. `tracks` is one page of the genre's visible songs, ordered by album artist, album, disc and track
  number. `total` is the genre's song count.
- Errors: `400 invalid_request`, `404 not_found` (unknown id, a library the caller cannot reach, or no visible track).

### GET /api/music/genres/:id/track-ids

For "play all" and "add all to a playlist".

- Response: `{ "trackIds": ["..."], "total": number }`. `trackIds` holds the first 500 visible tracks in the same order
  as the song pages (500 is also the most ids one playlist request takes). When `total` is more than 500 the rest is
  not included.
- Errors: `404 not_found`.

### GET /api/tracks

The Songs list.

- Query: `library`, `q`, `sort` (`title`, `artist`, `album`, `added`), `order`, `limit`, `offset`.
- Response: `{ "tracks": [TrackSummary], "total": number }`. The default sort is `title`. `total` is on every page;
  the server reuses it between pages while nothing in the database has changed (at most 60 s).
- Errors: `400 invalid_request`, `404 not_found` (library).

### GET /api/tracks/:id

One song, as a row of the Songs list.

- Access: any signed-in member; the song must be in a library the member can see.
- Response: a `TrackSummary`, the same object a row of `GET /api/tracks` has.
- Errors: `404 not_found`. A song that is unknown, hidden, missing from its bucket or in a library the member has no
  grant for all answer the same way.

### GET /api/music/search

- Query: `q` (required), `limit` (1 to 20, default 6, applies to each list).
- Response: `{ "albums": [AlbumSummary], "artists": [ArtistSummary], "tracks": [TrackSummary], "playlists": [PlaylistSummary], "genres": [GenreSummary] }`.
  Albums, artists and tracks are ranked by relevance. Playlists are the caller's own, matched by a
  case-insensitive substring of the name. Genres are matched the same way (by name, by name order).
- Errors: `400 invalid_request` when `q` is empty or has no letters or digits.

### GET /api/tracks/:id/stream

Direct play of one track. A local computation: no bucket request is made.

- Access: listener or above on the track's library. Does not need `canDownload`.
- Response: `{ "expiresAt": ms, "url": "...", "mime": "audio/mpeg", "durationMs": 0 }`. `url` is a presigned bucket GET
  and is the only place a presigned URL appears. Ask again when `expiresAt` is near (lifetime
  `SB_STREAM_URL_TTL_SECONDS`) and resume at the same position.
- Errors: `404 not_found`.

### POST /api/tracks/streams

The player's batch call, for the current track and the next ones in one round trip.

- Body: `{ "trackIds": ["...", ...] }`, 1 to 10 ids.
- Response: `{ "expiresAt": ms, "tracks": [ { "trackId", "url", "mime", "durationMs" } ], "unavailable": ["..."] }`.
  An id that is hidden, unknown, inaccessible or fails to presign goes into `unavailable`. The call itself does not
  fail for it.
- Errors: `400 invalid_request` (empty list, more than 10 ids).

### GET /api/tracks/:id/download

The download proxy for one track's file. It is the same handler as the book file download and has the same rules.

- Access: listener with `canDownload` on the track's library, else `403 download_forbidden`.
- Streams through the server with back-pressure. One `Range` (`206`, `416` with `Content-Range: bytes */size`),
  `If-Range`, `Accept-Ranges`, `ETag`, `Content-Disposition: attachment` with the file name, `Cache-Control: no-store`.
  The request is sent to the bucket with the ETag of the last scan: if the object changed, the answer is
  `409 stale_item` (rescan the library).
- At most `SB_DOWNLOAD_MAX_PER_USER` at once, else `429 too_many_downloads` with `Retry-After`. `?bg=1` (Background
  Fetch) is counted against `SB_DOWNLOAD_MAX_BG_PER_USER` instead.
- Errors: `404 not_found`, `403 download_forbidden`, `409 stale_item`, `416 range_not_satisfiable`,
  `429 too_many_downloads`.

### Playlists

Playlists are private to their owner: no sharing, no collaboration. Only the owner reorders. A playlist is
`manual` (an ordered list of tracks) or, since phase 8a, `smart` (rules evaluated live, see
[Smart playlists](#smart-playlists)). Smart playlists share the name space, the per-user cap
(`SB_PLAYLIST_MAX_PER_USER`) and the write limit with manual ones.
Names are trimmed, 1 to 100 characters, and unique per user ignoring case. A playlist holds a track at most once.
Writes are limited to 120 a minute per session (`429 rate_limited`) and are not audited. A playlist keeps its entries
even when a track disappears from a library: such entries are left out of responses and counted in
`unavailableCount` (and listed in `unavailableIds`), and they return by themselves if the track comes back.

#### GET /api/playlists

- Query: `trackId` (optional), `system=1` (optional).
- Response: `{ "playlists": [PlaylistSummary] }`, most recently updated first. With `trackId`, each item has
  `containsTrack` (used by an "add to playlist" sheet). Counts and duration cover visible tracks only. Every item
  has `kind` (`manual` or `smart`); a smart playlist's `trackCount` and `durationMs` are its live result.
- With `system=1` the first entry is the synthetic **Liked Songs** list
  `{ "id": "liked", "name": "Liked Songs", "kind": "liked", "trackCount", "durationMs", "updatedAt" }`
  (`updatedAt` is when likes last changed, `0` if never). It is not a row in `playlists`, cannot be renamed or
  deleted, and its id is only meaningful to `GET /api/likes` and as the play context `liked`. Without `system`
  the list is exactly as before.

#### POST /api/playlists

- Body: `{ "name": "...", "trackIds"?: ["..."], "albumId"?: "...", "albumIds"?: ["..."], "rules"?: SmartRules }`.
  Send at most one of `trackIds` (up to 500), `albumId` (adds the album's visible tracks in play order), `albumIds`
  (up to 100 albums: album order as given, then play order inside each; see `POST /api/playlists/:id/tracks`) and
  `rules` (creates a smart playlist, `kind: "smart"`).
- Response: `201`, a `PlaylistDetail` plus `"skipped": number`, the count of requested tracks left out because they
  were hidden, inaccessible, unknown or duplicated (`0` for a smart playlist).
- Errors: `400 invalid_request` (more than one of `trackIds`, `albumId`, `albumIds` and `rules`, bad rules, or a bad
  name), `400 invalid_rules` (a `library` rule outside your libraries),
  `404 not_found` (any album),
  `409 name_taken`, `409 playlist_limit`, `409 playlist_full`, `429 rate_limited`.

#### GET /api/playlists/:id

- Response: `PlaylistDetail` with `kind`. `tracks` are in list order. Entries that are hidden, purged or in a library
  the caller cannot see are omitted and counted in `unavailableCount`. `unavailableIds` lists them. For a smart
  playlist the rules are evaluated now, in your libraries: `tracks` is the live result (at most the rules' `limit`),
  `unavailableCount` is `0`, `rules` holds the rules and `contentHash` is a 16-character hash of the ordered track ids
  (equal hash = same list, for the offline "update available" check). `updatedAt` stays the time the rules were last
  edited, so it does not move when the library changes.
- Errors: `404 not_found`.

#### PUT /api/playlists/:id/tag-play

#### DELETE /api/playlists/:id/tag-play

The owner lets other members play this playlist from an NFC tag (`PUT`), or stops that (`DELETE`). Off by default. It is
a setting of the playlist, not of a tag.

- Owner only. Idempotent. Counts against the per-session write limit like the other playlist writes.
- Response: `204`. `DELETE` stores "off", which is not the same as never having set it. The owner's `GET /api/playlists/:id` shows the setting as `tagPlay` (`true` or `false`), and leaves it out until the owner has set it once.
- Errors: `404 not_found` (not the caller's playlist, or unknown: the same answer).

#### GET /api/playlists/:id/tag-play

The songs a tag tap plays, for the caller.

- Access: the owner always; any other signed-in member only while the owner has switched tag play on.
- Response: `{ "id": "...", "name": "...", "tracks": [TrackSummary] }`. The tracks are in the playlist's order
  (a smart playlist: its rules evaluated with the owner's own plays and likes), and only the ones the caller can see
  in the libraries they may reach. Nothing says how many were left out, and the owner is not named. A caller who can
  see none gets `"tracks": []`.
- Errors: `404 not_found` for an unknown or deleted playlist, and for one the caller may not use: the two look the same.
- Liked Songs is not covered: it stays per account.

#### PATCH /api/playlists/:id

- Body: `{ "name"?: "...", "rules"?: SmartRules, "coverAlbumId"?: "..." | null }`, at least one. `rules` only on a
  smart playlist. `coverAlbumId` works on manual and smart playlists: an album id sets the cover (the art of that
  album, fetched with `GET /api/items/:albumId/cover`), `null` clears it. The album must exist in your libraries.
  Setting or clearing the cover bumps `updatedAt`, like a rename.
- Response: `PlaylistSummary`, with `coverAlbumId` and `coverHash`.
- Errors: `404 not_found`, `409 name_taken`, `409 not_smart_playlist`, `400 invalid_request`, `400 invalid_rules`,
  `400 invalid_cover` (the album does not exist or is not in your libraries), `429 rate_limited`.

#### DELETE /api/playlists/:id

- Response: `204`. Also `204` for an unknown id or someone else's playlist (it reveals nothing).

#### POST /api/playlists/:id/tracks

- Body: `{ "trackIds": ["..."] }` (up to 500), `{ "albumId": "..." }`, or `{ "albumIds": ["..."] }` (up to 100
  albums). Exactly one of the three.
- Response: `200 { "added": number, "skipped": number }`. Tracks are appended in the order given (albums: in the
  order listed, each in play order). A track already in the playlist, or repeated in the request, is skipped. The
  whole request is checked against the playlist size cap first, so `playlist_full` adds nothing. A single unknown or
  inaccessible album fails the request with `404` and adds nothing. `updatedAt` moves only when something was added.
- Errors: `404 not_found` (playlist or album), `409 playlist_full`, `400 invalid_request`, `429 rate_limited`.

#### DELETE /api/playlists/:id/tracks/:trackId

- Response: `204`, also for a track that is not in the playlist. Positions are compacted.
- Errors: `404 not_found` (playlist).

#### PUT /api/playlists/:id/order

- Body: `{ "trackIds": ["..."] }`. The list must be exactly the playlist's current entries, each once, in the new
  order. That includes unavailable entries (the client has their ids in `unavailableIds`).
- Response: `PlaylistDetail`. `updatedAt` moves.
- Errors: `404 not_found`, `409 order_mismatch` (refetch and retry), `400 invalid_request`, `429 rate_limited`.
  `409 smart_playlist` on a smart playlist (also for `POST .../tracks` and `DELETE .../tracks/:trackId`).

### Smart playlists

A smart playlist is a `playlists` row with `kind: "smart"` and its rules in `rules_json`. It never has
`playlist_tracks` rows: the list is evaluated live, in the caller's libraries and over visible tracks only, every time
it is read (no background job, no cache). It holds at most 500 tracks and cannot be edited track by track (`409
smart_playlist`). "Save as playlist" (`freeze`) copies the current result into a normal playlist.

```json
SmartRules { "match": "all" | "any",
             "rules": [SmartRule],        // 1 to 20
             "sort": { "field": "added" | "title" | "artist" | "album" | "year" | "plays" | "lastPlayed" | "liked" | "random",
                       "order": "asc" | "desc" },
             "limit": 100 }               // 1 to 500, default 100
SmartRule  { "field": "genre" | "artist" | "albumArtist" | "album" | "title",
             "op": "is" | "isNot" | "contains" | "notContains", "value": "text" }
         | { "field": "year" | "plays" | "durationSec", "op": "eq" | "lt" | "gt", "value": 0 }
         | { "field": "year" | "plays" | "durationSec", "op": "between", "value": [0, 0] }
         | { "field": "added" | "lastPlayed", "op": "inLastDays" | "notInLastDays", "value": 30 }   // 1 to 3650
         | { "field": "lastPlayed", "op": "never" }
         | { "field": "liked", "op": "is", "value": true }
         | { "field": "library", "op": "is" | "isNot", "value": "<library id>" }                  // must be yours
         | { "field": "albumType", "op": "is" | "isNot", "value": "album" | "ep" | "single" | "compilation" }
```

- Text matching ignores case. `contains` is a literal substring match (`%`, `_` and `\` have no special meaning).
  `genre` compares the track's genres (any of them) after the same folding the scanner applies. `artist` matches any
  credited track artist, `albumArtist` the album's artist. `isNot` and `notContains` select tracks with no matching
  value (a track without genres matches `genre isNot rock`).
- `plays`, `lastPlayed` and `liked` are the caller's own. `added` is when the track was added to the library.
  `inLastDays N` means newer than N x 24 h before the server's clock. `notInLastDays` on `lastPlayed` includes tracks
  never played. `year` never matches an album without a year. `durationSec` is the track length in seconds.
- `random` orders by a per-playlist seed: the order is stable between reads until `reshuffle`.
- Rules are compiled to parameterised SQL from a closed list of fields and operators. A value is never part of the
  SQL text, so quotes, `--`, `;`, `%`, `_` and very long values (up to 10 000 characters) are just text.
- A rule or sort outside the lists, a missing value or a wrong value type is `400 invalid_request` (no SQL detail in
  the message). A `library` rule for a library you cannot reach is `400 invalid_rules` when creating, editing or
  previewing; later, if your access to a library is withdrawn, the playlist simply stops matching it.

#### POST /api/playlists/preview

Evaluates rules for the editor's live preview. Nothing is written.

- Body: `{ "rules": SmartRules }`.
- Response: `{ "total": number, "tracks": [TrackSummary] }`: `total` counts every match (ignoring `limit`), `tracks`
  is the first at most 50 of the result in sort order (`random` uses a fixed preview seed).
- Errors: `400 invalid_request`, `400 invalid_rules`, `429 rate_limited`.

#### POST /api/playlists/:id/freeze

- Creates a normal playlist named `<name> (saved)` (`<name> (saved 2)` and so on when taken) from the current result.
  It counts toward `SB_PLAYLIST_MAX_PER_USER`.
- Response: `201 PlaylistDetail` of the new (manual) playlist.
- Errors: `404 not_found`, `409 not_smart_playlist`, `409 playlist_limit`, `429 rate_limited`.

#### POST /api/playlists/:id/reshuffle

- New random seed. Only for a smart playlist that sorts by `random`. `updatedAt` does not change, `contentHash` does.
- Response: `PlaylistDetail`.
- Errors: `404 not_found`, `409 not_smart_playlist`, `409 not_random`, `429 rate_limited`.

### Likes

Liked Songs is private to the member: no route returns another member's likes, admins included. It is backed by
`track_likes (user_id, track_id, liked_at)` and is not a playlist. There is no foreign key on `track_id`: a track
that disappears (or a library the member loses access to) is **hidden, not deleted**, and counted in
`unavailableCount`; it returns if the track comes back. Deleting a library removes its likes. At most
`SB_LIKES_MAX` (default 10 000) likes per member. Write routes use the per-session write limit (120 a minute) and are
not audited. Every list below applies the caller's libraries and track visibility in SQL.

#### PUT /api/tracks/:id/like

- No body. Idempotent: liking again keeps the original `likedAt`.
- Response: `200 { "liked": true, "likedAt": ms }`.
- Errors: `404 not_found` (unknown, hidden or not in your libraries), `409 likes_full`, `429 rate_limited`.

#### DELETE /api/tracks/:id/like

- Idempotent, and allowed for a track you can no longer reach (so a member can clean up). Response:
  `200 { "liked": false }`.

#### POST /api/likes

- Body: `{ "trackIds": ["..."], "liked": boolean }`, 1 to 500 ids ("like all" on an album or a selection).
- Response: `200 { "changed": number, "skipped": number, "updatedAt": ms | null }`. `changed` is how many tracks
  actually changed state; `skipped` counts requested ids that were unreachable (liking only; unliking never skips).
- Errors: `400 invalid_request`, `409 likes_full` (nothing is added), `429 rate_limited`.

#### GET /api/likes

- Query: `sort` = `liked` (default, newest like first) | `title` | `artist` | `album`, `order`, `limit` (1 to 200,
  default 50), `offset`.
- Response: `{ "tracks": [TrackSummary], "total", "unavailableCount", "updatedAt": ms | null, "durationMs" }`.
  `total` and `durationMs` cover the visible liked tracks; `updatedAt` is when Liked Songs last changed (any like
  or unlike), for the offline staleness check.

#### GET /api/likes/ids

- Response: `{ "ids": ["..."], "updatedAt": ms | null }`: every liked track id in your libraries, newest first, at
  most `SB_LIKES_MAX`. A client keeps it as a set to draw hearts without touching the track responses.

Liked Songs is also a play context: `POST /api/plays` and `/api/sync` accept `contextType: "liked"` (the id is
always `"liked"`), and the Home shortcut tiles then include `{ "kind": "liked", "id": "liked", "title": "Liked Songs" }`.
`contextType: "radio"` is accepted too and never produces a shortcut tile.

### Music home

#### GET /api/music/home

One call, per member, in the caller's libraries. Rows come in this order; a row with fewer than 3 items is left out
(except "Recently added"), so a member with no history gets only that one.

```json
{ "rows": [
  { "id": "recent",     "title": "Recently played",        "items": [ContextTile] },            // up to 12
  { "id": "jump_back",  "title": "Jump back in",           "items": [AlbumSummary] },           // up to 12
  { "id": "top_month",  "title": "Most played this month", "items": [TrackSummary], "playAll": true },  // up to 25
  { "id": "added",      "title": "Recently added",         "items": [AlbumSummary] },           // up to 20
  { "id": "rediscover", "title": "Rediscover",             "items": [TrackSummary], "playAll": true }   // up to 25
] }
ContextTile { "kind": "album" | "playlist" | "liked" | "smart", "id", "title", "coverHash": string | null, "coverAlbumId"?: string | null, "lastPlayedAt": ms }
```

- A "play" is one `play_history` track row of the caller. "In the last N days" means newer than N x 24 h before now.
- **Recently played**: distinct contexts (album, playlist, smart playlist, Liked Songs) of plays in the last 30
  days, newest first. Radio is excluded; a play without a context counts as its album.
- **Jump back in**: albums with at least 3 plays in the last 60 days and none in the last 7, by play count then last
  play.
- **Most played this month**: tracks with at least 2 plays in the last 30 days, by count then last play.
- **Recently added**: albums by when they were added.
- **Rediscover**: tracks the caller liked, or played at least 5 times, with no play in the last 90 days, in a shuffle
  that is seeded per member and day (stable within a day, new tomorrow).
- Cached per member for 60 s; a play or a like by that member invalidates it. `GET /api/home` (app home) is unchanged.

### Radio

#### POST /api/music/radio

Similar music from the library, tags and listening history. Nothing leaves the server.

- Body: `{ "seed": { "type": "track" | "album" | "artist" | "genre" | "liked" | "tracks", "id"?: "...", "ids"?: ["..."] },
  "exclude"?: ["track id"], "limit"?: 25, "session"?: "..." }`. `id` is required for `track`, `album`, `artist` and
  `genre`; `ids` (1 to 10) for `tracks`; `liked` takes neither. `exclude` is up to 1000 ids already queued or played
  in this session. `limit` is 1 to 50 (default 25). `session` is the opaque token of the previous batch.
- Response: `{ "tracks": [TrackSummary], "session": "...", "seedTitle": "..." }`. Send `session` back with the next
  request to keep the mix consistent; an unknown token just starts a new session.
- Signals: same track or album artist (+3), genre overlap (Jaccard x 4), album year within 5 years of the seed's
  median (+1), co-play with a seed track in the caller's own sessions (+2 per session, at most +6) and across the
  server (+1 per member, at most +4, **only when at least 3 different members played both within one session**; the
  threshold is enforced in SQL), liked by the caller (+1.5), played by the caller in the last 24 h (-3), plus random
  jitter below 1. A session is plays with gaps under 30 minutes. At most 2 tracks per artist in any 10 and never two
  from the same album in a row; the seed track (track and album radio) is never returned. With too few candidates it
  fills from the seed's genres and then the whole library, so a library with any visible track always plays.
  Weights live in one constant (`RADIO_WEIGHTS`, `music/radio.ts`).
- Errors: `404 not_found` (seed unknown, hidden or not in your libraries), `400 invalid_request`,
  `429 rate_limited` (30 requests a minute per member, `Retry-After` set).

### POST /api/plays

Records one play of one track, for "recently played" shortcuts on Home. The only per-user music state besides
playlists. It writes one append-only history row and nothing else: no progress, no counters, no resume position.

- Body: `{ "clientId", "trackId", "contextType": "album" | "playlist" | "liked" | "radio" | null, "contextId": string | null, "startedAt": ms, "listenedMs": ms, "deviceId", "streamed"?: boolean }`.
  The client sends one entry per play, when the track ends, is skipped or is left. `streamed: false` marks a play from
  a downloaded offline copy (missing means `true`); it only feeds the admin bandwidth estimate.
- A play needs real listening of at least `min(SB_PLAY_MIN_SECONDS, half the track)`. Less is `400 invalid_request`.
  `listenedMs` is clamped to 0 to 6 hours. `startedAt` more than 5 minutes ahead is clamped to server time, and
  older than a year is `400 invalid_request`.
- `clientId` is a UUID the client makes. A repeat with the same `clientId` is not written again and returns
  `recorded: false`, so offline queues can replay safely.
- A `contextId` the caller cannot see (or a playlist that is not theirs) is stored as `null`. It never errors and
  never leaks.
- Response: `200 { "recorded": boolean }`.
- Errors: `404 not_found` (track hidden or inaccessible), `400 invalid_request`, `429 rate_limited`.
- Batches go through `POST /api/sync` (`plays`, up to 200 a call).

---

## Podcasts (`routes/podcasts.ts`, `routes/episodes.ts`)

Phase 4a. Podcast libraries (`kind: "podcast"`) hold shows (an `items` row, so a show's cover is served by
`GET /api/items/:id/cover`) and their episodes. A show is an RSS feed that the server polls. Episodes play from
the publisher, or from a copy the server keeps in the bucket or in the owner's Google Drive ("preserved"). Podcast libraries are never scanned or synced.

Rules for every route in this section:

- A session that is not restricted is needed. Results are scoped to the caller's accessible **podcast** libraries in
  the query. Something in a library the caller cannot see is `404 not_found`, never `403`. A `library` filter that is
  unknown or inaccessible (or not a podcast library) is `404 not_found`.
- Reading, following, playing, discovery and **adding a feed** need only access to the library (listener role).
  Changing, removing and refreshing a feed need the library admin role (server admins count everywhere) **or** being
  the user who added that feed (`podcasts.added_by`; feeds that predate it have none, so they are admin-managed).
  Pinning needs the library admin role. Anyone else gets `403 forbidden`.
- Saving episodes (`storageMode: "preserve"`, on add or when switching a feed to it) is refused with
  `409 bucket_read_only` when storage is read-only, `403 no_storage_allowance` when a non-admin adder has no storage
  allowance and `413 quota_exceeded` when it is full. Saved bytes count toward the adder's "storage used" (the same
  figure as uploads); server admins are unlimited. Stream mode never needs storage.
- **Google Drive podcast libraries** (`storageType: "gdrive"`, see "POST /api/libraries with `source`"). Saved copies are
  written to the owner's Google Drive, so only the owner may do anything that writes or trashes there. Others get
  `403 drive_owner_only`, and server admins are no exception. That covers: adding a feed with `preserve` or a
  `backfill`; changing `storageMode`, `retention`, `keepVideo` or `backfill`; pin and unpin; clearing saved copies;
  and removing a show with `deletePreserved=1`. Granted users can still follow, play, and add or remove stream-only
  feeds. The bucket rules above (`bucket_read_only`, `no_storage_allowance`, `quota_exceeded`) do not apply:
  a read-only Drive server, connection or a disconnected owner is `409 drive_read_only`, and the copies use the
  owner's Google storage, not the server allowance. A full Google Drive makes the copy fail with `storage_full`.
  `capabilities.preserve` in `GET /api/podcasts` is unchanged. Clients decide per library from its storage type.
- Management writes (add, patch, delete, refresh, clear, pin) share a limit of 20 a minute per session
  (`429 rate_limited`). Follow and unfollow use the progress write limit (120 a minute).
- `bucket`, `key`, `etag` and `prefix` are never returned. A feed URL is a secret (private feeds put a token in it):
  only callers who can manage the show see it, and it is never written to the audit log (only its host).
- Lists take `limit` (1 to 200, default 50) and `offset`, and return `{ <items-key>, "total" }`.
- `q` is turned into prefix matches on alphanumeric words, joined by AND. Text with no letters or digits is
  `400 invalid_request`.
- `503 podcasts_disabled` is returned by management, discovery, refresh and the audio endpoints when
  `SB_PODCASTS_ENABLED=false`. Reads and playback of existing data keep working.

Types:

```json
PodcastSummary { "kind": "podcast", "id": "...", "libraryId": "...", "title": "...", "author": null, "coverHash": null,
                 "storageMode": "stream", "episodeCount": 0, "unplayedCount": 0, "latestEpisodeAt": null,
                 "followed": true, "feedStatus": "ok", "lastPolledAt": null, "addedAt": 0 }
PodcastDetail  PodcastSummary + { "description": null, "siteUrl": null, "language": null, "explicit": false,
                 "retention": { "kind": "all", "value": null }, "keepVideo": false, "canManage": true,
                 "canDownload": true, "preservedCount": 0, "storageFullCount": null,
                 "feedUrl": null, "lastError": null, "consecutiveFailures": null, "nextPollAt": null,
                 "pollIntervalMinutes": null }
EpisodeSummary { "kind": "episode", "id": "...", "podcastId": "...", "podcastTitle": "...", "libraryId": "...",
                 "title": "...", "pubDate": 0, "durationMs": null, "mediaKind": "audio", "season": null, "number": null,
                 "type": "full", "explicit": false, "preserved": false, "pinned": false, "canDownload": true,
                 "coverHash": null, "progress": { "positionMs": 0, "durationMs": 0, "isFinished": false, "updatedAt": 0 } | null }
EpisodeDetail  EpisodeSummary + { "description": null, "enclosureSize": null, "preserveState": "none", "canPin": true }
```

- `storageMode` is `stream` or `preserve`. `feedStatus` is `pending` (never polled), `ok`, `error` (the third failed
  poll in a row onward) or `gone` (the publisher answered `410`; polling stopped, episodes stay).
- `unplayedCount` is, for the caller, how many of the newest 50 episodes published in the last 30 days are not finished
  (an episode in progress counts as unplayed).
- `retention.kind` is `all`, `last_n` or `days`. `value` is the count or the days (1 to 3650) and `null` for `all`.
- `feedUrl`, `lastError`, `consecutiveFailures`, `nextPollAt` and `pollIntervalMinutes` are `null` unless
  `canManage` is true. `lastError` is a short redacted text (a code and at most 200 characters), never a URL.
- `preserved` is true only for a healthy stored copy. `preserveState` is `none`, `queued`, `running`, `done` or
  `failed`. `mediaKind` is `audio` or `video` (an MP4 or M4V enclosure). `type` is `full`, `trailer` or `bonus`.
- `canDownload` comes from the caller's grant on the library. `canPin` is true for library admins (and server admins).
- `canManage` is true for library admins and for the user who added the feed. `storageFullCount` (managers only,
  else `null`) is how many episodes were skipped because the adder's storage allowance was full; they stay streamable
  (`preserveState: "failed"`, error `storage_full`) and a refresh retries them.
- An episode keeps its id when the feed changes, and episodes that disappear from a later feed are kept.

### GET /api/podcasts

- Query: `library` (id), `followed` (`1`), `q`, `limit`, `offset`.
- Response: `{ "podcasts": [PodcastSummary], "total": number, "capabilities": { "enabled", "preserve", "preserveReason", "storage", "discovery" } }`,
  by title, with followed shows first when `followed` is not given. `capabilities.preserve` is per caller: `false`
  when podcasts are disabled, the bucket is read-only (`SB_S3_READ_ONLY=true`), or a non-admin has no allowance or
  no room. `preserveReason` says which (`read_only`, `no_allowance`, `full`; `null` when allowed or disabled) and
  `storage` is `{ "usedBytes", "maxBytes" }` for non-admins (`null` for admins), so a client can explain it before
  the user tries. `capabilities.discovery` is `false` when podcasts are disabled or `SB_PODCAST_SEARCH_ENABLED=false`.
- Errors: `400 invalid_request`, `404 not_found` (library).

### GET /api/podcasts/:id

- Response: `PodcastDetail`.
- Errors: `404 not_found`.

### GET /api/podcasts/:id/episodes

- Query: `sort` (`newest` default, `oldest`), `filter` (`all` default, `unplayed`), `limit`, `offset`.
- Response: `{ "episodes": [EpisodeSummary], "total": number }`.
- Errors: `404 not_found`.

### GET /api/episodes

The "Latest episodes" list.

- Query: `followed` (`1`), `unplayed` (`1`), `sort` (`newest` default, `oldest`), `limit`, `offset`.
- Response: `{ "episodes": [EpisodeSummary], "total": number }`.

### GET /api/episodes/:id

- Response: `EpisodeDetail`.
- Errors: `404 not_found`.

### GET /api/podcasts/search

- Query: `q` (required), `limit` (1 to 20, default 6, applies to each list).
- Response: `{ "podcasts": [PodcastSummary], "episodes": [EpisodeSummary] }`, ranked by relevance. It searches
  show and episode titles, show names and authors in the caller's podcast libraries.
- Errors: `400 invalid_request` when `q` is empty or has no letters or digits.

### GET /api/podcasts/discover

Looks up shows in the iTunes Search directory, so anyone with a podcast library can find a feed to add. The server
makes the call: Apple sees the search term and the server's address, nothing about users.

- Access: any user with access to at least one podcast library, or server admin.
- Query: `q` (required, 1 to 100 characters after trimming), `limit` (1 to 25, default 15).
- Response: `{ "results": [ { "title", "author", "feedUrl", "itunesId", "episodeCount" } ] }`. Only these fields. No
  artwork is returned or fetched: the real cover comes from the feed after adding. `author`, `itunesId` and
  `episodeCount` can be `null`. A `feedUrl` that is not a valid http(s) URL is left out. A `feedUrl` is untrusted and
  goes through the full add flow when picked.
- Results are cached in memory for 10 minutes per normalised term. Upstream calls are spaced at least 3 seconds
  apart across the whole server.
- Errors:

  | Status | Code | When |
  | --- | --- | --- |
  | 404 | `not_found` | The caller has no podcast library, or `SB_PODCAST_SEARCH_ENABLED=false`. |
  | 503 | `podcasts_disabled` | `SB_PODCASTS_ENABLED=false`. |
  | 429 | `rate_limited` | More than 20 searches a minute for this session, or the server-wide queue is full. `Retry-After`. |
  | 502 | `search_unavailable` | The directory failed or answered badly. |
  | 400 | `invalid_request` | Bad `q` or `limit`. |

  `SB_PODCAST_SEARCH_URL` must be `https` unless its host is on `SB_PODCAST_ALLOW_HOSTS`; otherwise every search is
  `502 search_unavailable`.

### POST /api/podcasts

Adds a feed to a podcast library. The server fetches and parses the feed inside the request, with a 15 second
budget and the `SB_PODCAST_MAX_FEED_MB` cap, so a bad feed fails at once. The show's cover is fetched after the
response, so `coverHash` may be `null` at first; read `GET /api/podcasts` again to pick it up.

- Access: any user with listener access to that library (library admins and server admins included). The caller
  becomes the feed's adder and can manage it. Saving episodes (`storageMode: "preserve"`) also needs storage: see the
  rules at the top of this section.
- Body: `{ "libraryId": "...", "feedUrl": "...", "storageMode"?: "stream" | "preserve", "retention"?: { "kind", "value"? }, "keepVideo"?: boolean, "backfill"?: number }`.
  The defaults are `stream`, `{ "kind": "all" }`, `false` and `0`. `retention.value` is required for `last_n`
  and `days` (1 to 3650). `backfill` (0 to `SB_PODCAST_BACKFILL_MAX`) is how many of the newest existing
  episodes a `preserve` show also keeps; with `0` only episodes that appear later are kept.
- Response: `201 PodcastDetail`. The caller follows the new show.
- Audit: `podcast.add` with the library id, the podcast id and the feed host.
- Errors: `400 invalid_request` (bad body, `retention.value` out of range, `backfill` above the limit),
  `400 wrong_library_kind`, `404 library_not_found`, `403 forbidden`, `403 drive_owner_only` and
  `409 drive_read_only` (Drive library, `preserve` or `backfill`), `409 already_subscribed`,
  `409 bucket_read_only` (`preserve` on a read-only bucket), `403 no_storage_allowance` and `413 quota_exceeded`
  (`preserve` by a non-admin with no allowance, or with it full), `422 feed_url_invalid`, `422 feed_url_blocked`,
  `422 feed_unreachable`, `422 feed_too_large`, `422 not_a_feed`, `422 no_playable_episodes`,
  `429 rate_limited`, `503 podcasts_disabled`.

`already_subscribed` has one extra field, so a client can open the existing show:

```json
{ "error": { "code": "already_subscribed", "message": "already added", "podcastId": "..." } }
```

### PATCH /api/podcasts/:id

- Access: the user who added the feed, a library admin, or server admin.
- Body (all optional): `{ "storageMode", "retention", "keepVideo", "backfill", "pollIntervalMinutes" }`.
  `pollIntervalMinutes` is 15 to 1440. Other fields are as for add.
- Response: `PodcastDetail`.
- Switching to `preserve` queues new episodes and, with `backfill: N`, the newest N existing ones that retention
  would keep. Switching to `stream` stops queueing and leaves existing copies in place. Changing the retention
  marks or clears expiry at once, and nothing is deleted until the grace period (`SB_PODCAST_RETENTION_GRACE_HOURS`)
  has passed. `keepVideo` applies to copies made after the change.
- `preserve` on a read-only bucket is `409 bucket_read_only` and changes nothing, not even the other fields.
- Turning `preserve` on, or asking for a `backfill`, needs room in the adder's allowance: `403 no_storage_allowance`
  or `413 quota_exceeded`, and nothing changes.
- Audit: `podcast.update`.
- Drive library: `storageMode`, `retention`, `keepVideo` and `backfill` are owner-only (`403 drive_owner_only`; `409 drive_read_only`).
- Errors: `400 invalid_request`, `404 not_found`, `403 forbidden`, `403 drive_owner_only`, `409 drive_read_only`, `403 no_storage_allowance`, `409 bucket_read_only`,
  `413 quota_exceeded`, `429 rate_limited`, `503 podcasts_disabled`.

### DELETE /api/podcasts/:id?deletePreserved=0|1

- Access: the user who added the feed, a library admin, or server admin.
- Response: `204`. Also `204` for an unknown id. Episodes, follows and search entries are removed. Progress rows stay.
- Stored copies are kept in the bucket by default. Their database rows are removed, and the header
  `x-sb-preserved-kept: <n>` says how many objects were left. With `deletePreserved=1` the recorded objects
  are deleted first. If a delete fails, the answer is `502 delete_failed` and the show is kept. On a read-only
  bucket it is `409 bucket_read_only` and nothing changes.
- Audit: `podcast.remove`.
- Drive library: `deletePreserved=1` is owner-only and moves the recorded copies to the Drive bin (trash, never a
  permanent delete). Only files that carry the SoundBucket tags and are recorded for this library are trashed. If
  Drive refuses a trash, the record is dropped and the file is left. Without it, copies stay in Drive.
- Errors: `403 forbidden`, `403 drive_owner_only`, `409 bucket_read_only`, `409 drive_read_only`, `429 rate_limited`, `502 delete_failed`, `503 podcasts_disabled`.

### POST /api/podcasts/:id/refresh

Queues one poll of the feed at once. It joins a poll that is already running, and it also retries episodes whose
copy had failed (including those marked `storage_full`).

- Access: the user who added the feed, a library admin, or server admin.
- Response: `202 { "queued": true }`.
- At most one refresh per show per 60 seconds: `429 rate_limited` with `Retry-After`.
- Errors: `404 not_found`, `403 forbidden`, `429 rate_limited`, `503 podcasts_disabled`.

### POST /api/podcasts/:id/preserved/clear

Marks the stored copies of the show as expired now, for the cleanup after switching a show back to `stream`. The
grace period applies before anything is deleted.

- Access: the user who added the feed, a library admin, or server admin.
- Body: `{ "includePinned"?: boolean }`, default `false`. Pinned copies are expired only with `true`, and then they
  are unpinned as well.
- Response: `200 { "expired": number }`, the number of copies marked.
- In a `preserve` show the next retention evaluation applies the policy again and clears expiry on copies the
  policy keeps, so this mostly matters for `stream` shows.
- Audit: `podcast.update`.
- Drive library: owner-only (`403 drive_owner_only`, `409 drive_read_only`).
- Errors: `404 not_found`, `403 forbidden`, `403 drive_owner_only`, `409 bucket_read_only`, `409 drive_read_only`, `429 rate_limited`, `503 podcasts_disabled`.

### POST /api/podcasts/:id/held/release

Queues the episodes a refresh held back when most of a `preserve` feed changed at once (GUID churn; see
OPERATIONS.md, Held episodes). Same access and Drive rules as `preserved/clear`.

- Body: `{ "limit"?: number }`, queue only the newest N; the rest stay held.
- Response: `200 { "queued": number, "stillHeld": number }`. Audit: `podcast.update` with `releasedHeld`.

### PUT /api/podcasts/:id/follow and DELETE /api/podcasts/:id/follow

- Access: any user who can see the show. Per user, idempotent.
- Response: `204`.
- Errors: `404 not_found`, `429 rate_limited`.

### PUT /api/episodes/:id/pin

Pins an episode so it is kept as a stored copy whatever the show's mode and retention are.

- Access: library admin or server admin.
- Body: `{ "pinned": boolean }`.
- Response: `EpisodeDetail`. Pinning queues the copy. Unpinning in a `stream` show expires the copy (after the
  grace period). In a `preserve` show retention decides.
- Drive library: pin and unpin are owner-only (`403 drive_owner_only`, `409 drive_read_only`).
- Audit: `episode.pin`.
- Errors: `404 not_found`, `403 forbidden`, `403 drive_owner_only`, `409 bucket_read_only` (pinning only; nothing changes), `409 drive_read_only`, `429 rate_limited`,
  `503 podcasts_disabled`.

### GET /api/episodes/:id/stream

Chooses where the player should read the episode from. A local computation: no bucket and no publisher request.

- Access: listener or above on the show's library. Does not need `canDownload`.
- Response:

```json
{ "expiresAt": 0, "source": "presigned", "url": "...", "mime": "audio/mpeg", "durationMs": null,
  "mediaKind": "audio", "fallbackUrl": "/api/episodes/<id>/fetch", "watch": null }
```

- `source` is `presigned` (a healthy stored copy: a presigned bucket GET), `direct` (the publisher's `https:`
  enclosure URL, which the browser fetches itself) or `proxy` (the `fetch` route below, for an `http:` enclosure or
  when `SB_PODCAST_PROXY_ALL=true`). `fallbackUrl` is always the proxy URL, for when a direct URL fails in the
  browser (blocked by the publisher, mixed content, an error).
- A healthy copy in a Google Drive podcast library has `source: "proxy"` and `url: "/api/episodes/<id>/fetch"`. The
  server streams it through the Drive reader, with the block cache and `Range`. If the owner is disconnected, the
  answer falls back to the publisher's file. A copy that is missing in Drive is marked missing and queued again.
- `watch` is `null` for audio. For `mediaKind: "video"` it is `{ "source", "url" }` for the video itself (a stored copy
  that kept its video, else the enclosure, direct or proxy as above).
- `expiresAt` is the presign expiry, or now plus `SB_STREAM_URL_TTL_SECONDS` for the other sources. A presigned
  `url` appears only here.
- Errors: `404 not_found`, `403 forbidden`.

### GET /api/episodes/:id/fetch

The enclosure proxy. It serves a stored copy, or streams the publisher's file through the server. Every outbound hop
goes through the same address policy as feed polling.

- Access: listener or above. Variants by query:
  - none (playback): no `canDownload` needed, `Content-Disposition: inline`, at most `SB_PODCAST_PROXY_MAX_PER_USER`
    at once (`429 too_many_downloads`, `Retry-After: 5`).
  - `?dl=1` (an offline download) and `?bg=1` (Background Fetch, implies `dl=1`): need `canDownload`
    (`403 download_forbidden`), `Content-Disposition: attachment`, and count against `SB_DOWNLOAD_MAX_PER_USER` and
    `SB_DOWNLOAD_MAX_BG_PER_USER`.
  - `&audio=1` (video episodes only, `400 invalid_request` for audio): serves the audio-only file (a stored audio copy
    or the audio cache, see below). Needs `canDownload`. `409 audio_not_ready` when it does not exist yet.
- A copy in a Google Drive podcast library is read from Drive through the owner's connection (block cache, one `Range`). Without a connection it falls back to the publisher.
- A stored copy is served by the same code as track downloads (strong `ETag`, one `Range`, `If-Range`, `206`, `416`,
  back-pressure), but playback of it needs no `canDownload`. If the object has vanished from the bucket, the copy is
  marked missing and the answer falls back to the publisher's file.
- Without a copy, the server streams the enclosure with the client's single `Range` and `If-Range` forwarded. A `206`
  and `Content-Range` pass through. If the publisher answers `200` to a ranged request, so does the proxy, with the
  whole body: the client restarts that file from 0. `Content-Length`, `Accept-Ranges` and `ETag` pass through.
  `Content-Type` is the publisher's if it is `audio/*` or `video/mp4`, `video/x-m4v`, else the type from the feed, else
  `application/octet-stream`. `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`.
- A publisher `404` or `410` is `404 not_found`. Any other publisher error, a timeout or a refused redirect is
  `502 upstream_error`. If the publisher's body ends early, the client connection is destroyed instead of ended
  cleanly, so a cut file is never mistaken for a complete one.
- Errors: `404 not_found`, `403 forbidden`, `403 download_forbidden`, `409 stale_item`, `409 audio_not_ready`,
  `416 range_not_satisfiable`, `429 too_many_downloads`, `502 upstream_error`, `503 podcasts_disabled`.

### POST /api/episodes/:id/audio and GET /api/episodes/:id/audio

The audio cache for video episodes. It makes an audio-only file on the server (a lossless remux, no transcoding) so
a video episode can be downloaded for offline listening, also when the bucket is read-only. The file is served by
`GET /api/episodes/:id/fetch?dl=1&audio=1`.

- Access: listener with `canDownload` (`403 download_forbidden`).
- `POST` starts the work and is idempotent. Responses: `200 { "state": "ready", "size": number }` when the file exists
  (also when a stored copy is already audio-only), `202 { "state": "preparing", "bytesDone": number }` while it is
  being made.
- `GET` returns the state without starting anything: `{ "state": "none" | "preparing" | "ready" }`, with `size` when
  ready and `bytesDone` (the download phase) while preparing.
- A failed attempt is `422 audio_extract_failed` with `error.reason` (`unsupported_audio_codec`, `extract_failed` or
  `not_video` for an audio episode). A recent failure is remembered for 10 minutes and returned again by both calls,
  so a client does not retry in a loop.
- Errors: `404 not_found`, `403 forbidden`, `403 download_forbidden`, `422 audio_extract_failed`, `503 podcasts_disabled`
  (`POST` only).

---

## Sharing (`routes/shares.ts`, `routes/shares-public.ts`)

Snippet sharing: a member picks a short range of a song, podcast episode, audiobook or sermon and gets a link. Anyone with the
link hears that clip on a small public page; no account is needed. The server cuts the clip itself (AAC-LC, 128 kbit/s, stereo,
44.1 kHz, `.m4a`, a short fade in and out), so a link never reaches the full file. Links last `SB_SHARE_TTL_DAYS` (30) and can be
revoked by the sharer or an admin. A member can also share a whole playlist (manual, smart or Liked Songs) as one link: see
[Playlist links](#playlist-links) below. Wire types: `packages/api/src/shares.ts`. Settings: [OPERATIONS.md](OPERATIONS.md#snippet-sharing).

```json
ShareKind  = "track" | "episode" | "book" | "sermon" | "playlist"   // "book" is an audiobook; sermons are told apart by items.kind
ShareState = "preparing" | "ready" | "failed"               // derived, not stored
ShareLimits = { "enabled": true, "minMs": 5000, "maxMusicMs": 60000, "maxSpokenMs": 300000, "ttlDays": 30, "maxActive": 100,
  "maxPlaylistTracks": 200 }                                // 0: playlist sharing is off (hide "Share playlist")
ShareOut = { "id": "...", "kind": ShareKind, "targetId": "...", "title": "...", "subtitle": "..." | null,
  "startMs": 0, "endMs": 0, "trackCount": 0 | null, "createdAt": 0, "expiresAt": 0,
  "state": ShareState, "failure": "source_unavailable" | "unsupported_audio" | "too_large" | "build_failed" | null,
  "url": "https://.../s/<token>", "path": "/s/<token>", "playCount": 0, "lastPlayedAt": 0 | null }
```

`url` is `SB_PUBLIC_URL` plus `path`; with no public URL it is built from the request's own origin (and is just `path` when the
`Host` header is not a plain host name). `title` and `subtitle` (artist, podcast name, author or preacher) are snapshots from
creation. `startMs` and `endMs` are positions in the whole item (the track, the episode, the whole audiobook or sermon) and are
the range actually used. `state` is `ready` when the clip file exists, `preparing` while it is being cut (or will be cut on the
first request, because the clip files are a cache), `failed` after a failed build; `failure` then says why.
`trackCount` is the number of songs in a playlist link and `null` for every other kind. A playlist link is always `ready`
(its songs are cut when first played); there `targetId` is the playlist id (`liked` for Liked Songs), `title` the playlist
name, `subtitle` "N songs" (or "1 song"), `startMs` is 0 and `endMs` the total playing time of the clips.

### GET /api/shares

- Access: any session.
- Response: `{ "limits": ShareLimits, "shares": [ShareOut] }`: the caller's active links (not expired, not revoked, not failed),
  newest first. With sharing off (`SB_SHARES_ENABLED=false`) it still answers, with `limits.enabled: false` and an empty
  list, so a client can hide its Share button.

### POST /api/shares

- Access: any session.
- Body: `{ "kind": ShareKind, "id": "<track, episode or item id>", "startMs": 0, "endMs": 30000 }`. For `kind: "playlist"`
  the body is `{ "kind": "playlist", "id": "<playlist id>" }` (or `"liked"`) and `startMs`/`endMs` must be left out; see
  [Playlist links](#playlist-links). For every other kind both are required.
- Response `201`: `ShareOut`. The call waits up to 20 seconds for the clip: `state` is `ready`, or `preparing` when the
  build is still running (the link already works; the public page waits too). Poll `GET /api/shares/:id` once a second.
  A failed first build still answers `201` with `state: "failed"` and a `failure` code; that row is hidden from the lists,
  does not count against the active limit and is removed after a day. Only the first build can do this: once a clip has
  been built, a link stays listed, working and revocable even if a later rebuild (the clip files are a cache) fails.
- The caller needs the `listener` role on the target's library, through the same library scopes as the stream routes. A
  hidden or foreign target, an unknown id, or a `kind` that does not match the target (`sermon` against a book, `book`
  against a sermon, a track id as an episode) is `404 not_found`, never `403`.
- Range rules: whole milliseconds, `0 <= startMs < endMs`; `endMs` is clamped to the item's duration; at least 5 seconds; at
  most `maxMusicMs` for a track and `maxSpokenMs` for an episode, audiobook or sermon.
- Audiobooks and sermons that are split over several files: the clip comes from the file that holds `startMs`. A range that
  runs into the next file is cut at the end of that file (the response shows the end actually used). With less than 5
  seconds left in that file the answer is `400 range_too_short`.
- Limits: 20 creates per hour per member (`429 rate_limited`, `Retry-After`), and `SB_SHARE_MAX_ACTIVE_PER_USER` active links
  (`409 too_many_shares`).
- Errors:

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_request` | A malformed body (missing field, a number sent as text, `startMs`/`endMs` missing for a clip or sent for a playlist). |
| 400 | `invalid_range` | The range breaks a rule above. The error object also carries `maxMs` (the cap for this kind) and `minMs` (5000). |
| 400 | `range_too_short` | A book or sermon range that starts less than 5 seconds before the end of its file. Move the start earlier. |
| 400 | `empty_playlist` | A playlist link of a playlist with no song the member can share. |
| 400 | `playlist_too_long` | The playlist has more than `SB_SHARE_PLAYLIST_MAX_TRACKS` songs. The error object also carries `maxTracks`. |
| 403 | `sharing_disabled` | `SB_SHARES_ENABLED=false`. |
| 403 | `playlist_sharing_disabled` | `SB_SHARE_PLAYLIST_MAX_TRACKS=0` (clip sharing still works). |
| 404 | `not_found` | Unknown, hidden or foreign target (for a playlist: not the member's own), or a wrong `kind`. |
| 409 | `too_many_shares` | The member already has `SB_SHARE_MAX_ACTIVE_PER_USER` active links. |
| 429 | `rate_limited` | More than 20 creates in an hour. |
| 503 | `share_busy` | Too many clips are waiting to be cut (2 at a time, 20 waiting). `Retry-After: 5`. |

### Playlist links

`POST /api/shares` with `{ "kind": "playlist", "id": "<playlist id>" }` shares a whole playlist of the caller (manual or smart; `id`
`liked` is Liked Songs; someone else's playlist is `404`). Anyone with the link sees the track list on a public page and can
play every song, in order, with no account.

- **Snapshot.** The link holds the playlist as it was when shared: its name and its songs in order (smart playlists: their
  result at that moment). Renaming, editing or deleting the playlist later changes nothing; share again to update.
- **Songs.** Only songs the caller can reach are put in (the same rule as sharing one song: visible, in a library where the
  caller is a listener); others are skipped silently. None left is `400 empty_playlist`; more than `SB_SHARE_PLAYLIST_MAX_TRACKS`
  (default 200) is `400 playlist_too_long` with `maxTracks`, never cut short. `0` turns playlist sharing off
  (`403 playlist_sharing_disabled`, `limits.maxPlaylistTracks: 0`).
- **Each song plays from its start up to `maxMusicMs`** (`SB_SHARE_MAX_MUSIC_SECONDS`, 60 by default, up to 600), fixed when the
  link is made. A longer song is cut at the cap with a fade out; a song that fits plays whole, with no fades. Songs shorter than
  5 seconds are shared whole.
- **Nothing is cut at creation.** `POST` answers `201` at once with `state: "ready"`. A song is cut on its first public request.
- One playlist link counts as one link toward `SB_SHARE_MAX_ACTIVE_PER_USER` and one toward the 20-an-hour create limit.
  Lifetime, revoking and the lists (`GET /api/shares`, `GET /api/admin/shares`) are the same as for a clip link; clients
  tell playlist links apart by `kind: "playlist"`.
- Audit: `share.create` and `share.revoke` carry `kind: "playlist"` and `trackCount`.

### GET /api/shares/:id

- Access: any session. Response: `ShareOut`. Only the caller's own, not-revoked links; anything else is `404 not_found`.

### DELETE /api/shares/:id

- Access: any session; the owner, or an admin for any link. Response `204`. Sets the revocation time and deletes the clip
  file; the public link answers `410` at once. Revoking twice is harmless. Someone else's link is `404` for a non-admin.
  Writes the audit event `share.revoke` (`details.by` is `owner` or `admin`).

### GET /api/admin/shares?userId=&cursor=&limit=

- Access: admin. Query: `userId` (optional), `cursor` (the `nextCursor` of the previous page), `limit` (1 to 200, default 50).
- Response: `{ "shares": [ShareOut + { "userId": "...", "username": "...", "cacheBytes": 0 }], "nextCursor": "..." | null }`: the
  active links of everyone, newest first. `cacheBytes` is the size of the link's audio on the server's disk now (a playlist
  link: all its songs cut so far); `0` when nothing is cached. Clients that do not know the field ignore it.

### GET /api/admin/shares/cache

- Access: admin (`403 admin_required` otherwise). The clip cache folder (`SB_SHARES_DIR`) as it is on disk.
- Response `ShareCacheSummary`: `{ "totalBytes", "fileCount", "budgetBytes", "idleDays", "links": [...], "linkCount", "truncated" }`.
  `budgetBytes` is `SB_SHARE_CACHE_MAX_MB` in bytes, `idleDays` is `SB_SHARE_CACHE_IDLE_DAYS` (`0`: the idle rule is off).
  Only finished clip files count; temporary files of builds in progress do not. `links` has one entry per link id that has files,
  largest first (ties by id), at most 500; `linkCount` is how many there are and `truncated` is `true` when `links` was cut.
  Each entry is `{ "shareId", "bytes", "fileCount", "lastUsedAt", "title", "kind", "userId", "username", "active" }`:
  `lastUsedAt` is the newest time (ms) a file was written or served, which is what the idle rule counts from; `title`, `kind`,
  `userId` and `username` are `null` for files with no link row; `active` is `false` for a revoked or expired link or one with
  no row (the hourly purge deletes those files).

### POST /api/admin/shares/cache/clear

- Access: admin; the same session and CSRF rules as every `/api/admin/*` write. Body: `{ "shareId": "..." }` for one link, or
  `{}` for every link.
- Deletes the cached audio files (`<id>.m4a`, and `<id>.<n>.m4a` for the songs of a playlist link). It does **not** revoke or
  change any link: the next play cuts the audio again. Temporary files of builds in progress are never touched. A file that was
  written or served in the last 5 minutes (it may be playing) or whose build is running is left alone and counted in `skipped`.
- Response `200` `ShareCacheClearResponse`: `{ "files": 2, "bytes": 5000000, "skipped": 0 }`. Naming a link that has nothing cached
  is `200` with zeros; a `shareId` with no link and no files is `404 not_found`; a malformed body is `400 invalid_request`.
- Audit: `share.cache_clear` with `details` `scope` (`all` or `one`), `shareId` (one only), `files`, `bytes`, `skipped`.

### Public routes

No session, no cookie, `config.public`. All routes share one per-address limiter, `share_public`: 120 requests a minute
(separate from the invite and reset limiter; `429 rate_limited` with `Retry-After`). A link works when sharing is on, the
row exists, is not revoked or expired, the sharer is not disabled and still has the `listener` role on the library, and the
target still exists and is playable. Otherwise the answer is the same "This link has ended" page, `404` for a token that
was never issued (or is not 22 base64url characters, which is answered without a database query) and `410` for one that
has ended. These paths are never the web app: the app's service worker and SPA fallback leave `/s/...` alone.

| Route | Answers |
| --- | --- |
| `GET /s/:token` | A server-rendered HTML page that works with no JavaScript (it carries the same one inline script as a playlist page, below, which shows "Getting the audio ready…" while a started player waits for sound): cover, title, subtitle, kind (Song, Podcast episode, Audiobook, Sermon), clip length, "Shared with SoundBucket" and `<audio controls preload="metadata">`. Open Graph tags (`og:title`, `og:description`, `og:image`, `og:audio`, `og:audio:type`, `og:type`) and `twitter:card=summary`. It never shows who shared it, the library or anything else on the server. Library text is HTML-escaped. |
| `GET /s/:token/audio` | The clip: `audio/mp4`, `Accept-Ranges`, `Range` and `If-Range`, `Content-Disposition: inline`, `Cache-Control: private, no-store`. A missing file is rebuilt: the request waits up to 20 seconds, else `503 share_preparing` with `Retry-After: 5` (`503 share_busy` when the queue is full). A rebuild that failed is not retried by public requests when the cause is permanent (not audio, too large) and otherwise only after 1 minute, doubling to 1 hour. A link revoked while the request waited answers `410`. Counts a play when a request starts at byte 0, at most once per token and address per 10 minutes. |
| `GET /s/:token/cover` | The target's cover (thumbnail size) or a placeholder image. `Cache-Control: private, max-age=300`. A playlist link: the cover of the first song that is still available and has art. |
| `GET /s/:token/audio/:idx` | Playlist links only: the clip of song `idx` (0-based, in the snapshot's order), with the same headers, `Range` support, on-demand cutting (`503 share_preparing`, `503 share_busy`) and play counting as `/audio`. At most 2 songs of one link, and 6 songs of all playlist
links together, are being cut at a time; a request beyond that gets `503 share_preparing` with `Retry-After: 5` (never `share_busy`), so
visitors cannot fill the build queue that member creates need. `404 not_found` for an index outside the snapshot, a non-numeric one, or on a link that is not a playlist. `404 track_unavailable` when that song has gone away, is hidden, or the sharer can no longer reach its library; the other songs keep working. |

A playlist link answers `GET /s/:token` with a playlist page instead: the name, "N songs · total time", the cover and an ordered list
of rows (number, title, artists, length), each with its own `<audio controls preload="none" src="./<token>/audio/<idx>">`. It works
with no JavaScript. Songs that are unavailable when the page is rendered show only "Unavailable song" (numbering is kept) with no title, artist,
length or player, and the total time counts only the available songs; nothing else on the page reveals them. Open Graph:
`og:title` is the playlist name, `og:description` "N songs", `og:type` `music.playlist`, no `og:audio`. One inline script (it
shows "Getting the audio ready…" under a started player that is waiting for sound, pauses the other players when one starts, starts the next song when one ends, marks the playing row and retries a started
song once, after 5 seconds, if it failed to load; no network, no storage) is allowed by a `script-src 'sha256-...'` hash in the CSP of the clip and playlist pages (the "ended" page has no script), computed from its exact text; there is no `unsafe-inline`.
Song titles come from file tags and are HTML-escaped, never put into the script. A playlist link ends (the "ended" page, `410`)
when it expires, is revoked, sharing or playlist sharing is off, or the sharer is disabled; it does not end when single songs
become unavailable, unless none is left. A play counts on the first request from byte 0 of any song, once per token and
address per 10 minutes.

The clip page is sent with `Content-Security-Policy: default-src 'none'; img-src 'self'; media-src 'self'; style-src 'sha256-...'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
`X-Robots-Tag: noindex`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.

Audit events: `share.create` (`details`: `shareId`, `kind`, `targetId`, `title`, `startMs`, `endMs`; for a playlist link `trackCount` instead of the range) and `share.revoke` (`trackCount` too for a playlist link); `share.cache_clear` for an admin clearing the cache.
Every response under `/s/`, errors included, carries `Cache-Control: no-store` (or its own, see above), `X-Robots-Tag: noindex`, `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`.
Metrics: `sb_shares_created_total`, `sb_share_plays_total`, `sb_share_clip_builds_total{result}`.

---

## Admin

Every route under `/api/admin/` is admin only, checked before the body is read. A non-admin gets
`403 admin_required`, a caller with no session `401 unauthorized`, and an admin in a restricted session
`403 mfa_setup_required`.

### Bandwidth

#### GET /api/admin/usage

Bandwidth per user and overall. Days are UTC calendar days. Unflushed in-memory counts (written every 30 seconds)
are included.

- Access: server admin only (`403 admin_required` otherwise).
- Response: `200`

```json
{
  "generatedAt": 1767139200000,
  "overall": {
    "today": 0, "last7d": 0, "last30d": 0, "allTime": 0,
    "bySource": { "stream_proxied": 0, "download": 0, "podcast_proxy": 0, "stream_estimated": 0 }
  },
  "daily": [ { "day": "2025-12-02", "bytes": 0 } ],
  "users": [
    {
      "userId": "...", "username": "alice", "adminLabel": null,
      "today": 0, "last7d": 0, "last30d": 0, "allTime": 0,
      "bySource": { "stream_proxied": 0, "download": 0, "podcast_proxy": 0, "stream_estimated": 0 }
    }
  ]
}
```

- `today` is the current UTC day, `last7d` and `last30d` include today. `bySource` is the split of the **last 30
  days**. `allTime` covers the retained rows (400 days).
- `daily` has 30 entries, oldest first, zero-filled.
- `users` lists every account (zeros included), most bytes in the last 30 days first.
- Sources: `stream_proxied` (Google Drive playback through the server), `download` (the offline download proxy,
  including episode downloads), `podcast_proxy` (episode playback relayed through the server) are measured as the
  bytes written to the client. `stream_estimated` is direct play from the bucket, which the server never sees,
  estimated from listening time (see OPERATIONS).

### Users

#### GET /api/admin/users

- Access: admin.
- Response: `200 {"users": [AdminUser, ...]}`.

```json
{
  "id": "...", "username": "alice", "displayName": "Alice", "adminLabel": null, "isAdmin": false,
  "disabled": false, "disabledAt": null, "totpEnabled": false, "passkeyCount": 0,
  "passwordChangedAt": 1767139200000, "createdAt": 1767139200000, "updatedAt": 1767139200000
}
```

No password hashes or TOTP secrets are returned.

`adminLabel` is a private name an admin gave the account (a string up to 64 characters, or `null`). It appears
only in these admin responses: never in `/api/me`, login, library or playlist responses, and the user never sees it.

#### POST /api/admin/users

Creates a user. The user is not forced to change the password. If policy requires two-factor for this
user, they set it up at first login.

- Access: admin.
- Body:
  - `username` (string, required).
  - `password` (string, required).
  - `displayName` (string, optional, up to 100 characters).
  - `isAdmin` (boolean, default `false`).
  - `currentPassword`, `totpCode`: the caller's step-up (see "Step-up for sensitive admin actions"),
    required with `isAdmin: true`.
- Response: `201 {"user": AdminUser}`.
- Errors: `400 invalid_username`, `400 invalid_password`, `409 username_taken`, `400 invalid_request`,
  `403 step_up_required`, `403 step_up_failed`.

#### GET /api/admin/users/:id

- Access: admin.
- Path: `id`.
- Response: `200 {"user": AdminUser}`.
- Errors: `404 user_not_found`.

#### PATCH /api/admin/users/:id

Changes a user. At least one field is needed. Disabling a user ends all their sessions. The change is
all or nothing: when any part is refused (for example `409 last_admin`), nothing is applied or audited.

- Access: admin.
- Path: `id`.
- Body (at least one field):
  - `displayName` (string up to 100 characters, or `null` to clear).
  - `adminLabel` (private name only admins see: 1 to 64 characters after trimming, no control characters;
    `null` or `""` clears it). Audited as `user.update` with `adminLabel: {from, to}`.
  - `isAdmin` (boolean).
  - `disabled` (boolean).
  - `currentPassword`, `totpCode`: the caller's step-up (see "Step-up for sensitive admin actions"),
    required when `isAdmin: true` promotes a user who is not an admin yet. They do not count as a change.
- Response: `200 {"user": AdminUser}`.
- Errors:
  - `404 user_not_found`
  - `409 last_admin`: the change would leave no active admin.
  - `400 invalid_request`: no fields sent, or only step-up fields (`currentPassword`, `totpCode`, `passkey`) (message `nothing to change`), or a bad value.
  - `403 step_up_required`, `403 step_up_failed`.

#### POST /api/admin/users/:id/password-reset

Makes a one-time reset link. It is valid for 24 hours, and ends early when the user's password changes
by any route (or the account is disabled). Making a new link ends the previous one.

- Access: admin, with step-up.
- Path: `id`. Not the caller's own id.
- Body: `currentPassword` (required), `totpCode` (required when the caller has two-factor on).
- Response: `200 {"url": "https://.../reset/<token>", "expiresAt": ...}`. If `SB_PUBLIC_URL` is not set,
  the response is `200 {"code": "<token>", "expiresAt": ...}` instead.
- Errors: `404 user_not_found`, `403 self_target_refused`, `403 step_up_required`,
  `403 step_up_failed`, `429 rate_limited`.

#### POST /api/admin/users/:id/totp-reset

Turns two-factor off, deletes recovery codes, and ends all the user's sessions.

- Access: admin, with step-up.
- Path: `id`. Not the caller's own id.
- Body: `currentPassword` (required), `totpCode` (required when the caller has two-factor on).
- Response: `200 {"ok": true}`.
- Errors: `404 user_not_found`, `403 self_target_refused`, `403 step_up_required`,
  `403 step_up_failed`, `429 rate_limited`.

#### DELETE /api/admin/users/:id/sessions

Ends all of the user's sessions.

- Access: admin.
- Path: `id`.
- Response: `200 {"revoked": 3, "passkeysRemaining": 1}`. The number of sessions ended, and how many passkeys can still sign in (they are not removed).
- Errors: `404 user_not_found`.

### Invites

#### GET /api/admin/invites

- Access: admin.
- Response: `200 {"invites": [Invite, ...]}`.

```json
{
  "id": "...", "status": "ok", "createdBy": "...", "createdAt": 1767139200000,
  "expiresAt": 1767398400000, "maxUses": 1, "uses": 0, "makeAdmin": false,
  "grants": [ { "libraryId": "...", "role": "listener", "canDownload": true } ],
  "note": "for the Smith family"
}
```

`status` is `ok`, `expired`, `revoked` or `used_up`.

#### POST /api/admin/invites

Makes an invite code. The code is shown once, in `url` or `code`.

- Access: admin.
- Body (all optional):
  - `expiresInHours` (number, more than 0 and at most 8760). Default `SB_INVITE_DEFAULT_HOURS`, which is 72.
  - `maxUses` (integer, 1 to 1000). Default 1.
  - `makeAdmin` (boolean). Default `false`. `true` needs the caller's step-up (`currentPassword`,
    `totpCode`): otherwise `403 step_up_required` / `403 step_up_failed`.
  - `grants` (array, at most 200 items). Each item is `{ "libraryId": "...", "role": "listener" | "library_admin", "canDownload": true }`. `canDownload` defaults to `true`. Each library may appear once.
  - `note` (string, up to 200 characters, or `null`).
- Response: `201`.

```json
{ "id": "...", "url": "https://.../invite/<code>", "expiresAt": 1767398400000, "maxUses": 1, "makeAdmin": false, "grants": [] }
```

  `url` is returned only when `SB_PUBLIC_URL` is set. Otherwise `code` is returned instead.
- Errors: `400 unknown_library`, `400 invalid_request`.

#### DELETE /api/admin/invites/:id

Revokes an invite. It stays in the list with status `revoked`.

- Access: admin.
- Path: `id`.
- Response: `200 {"ok": true}`.
- Errors: `404 invite_not_found`.

### Libraries

A library is a named set of objects in the media bucket, under one prefix. Creating one does not write to the bucket.

#### GET /api/admin/libraries

- Access: admin.
- Response: `200 {"libraries": [{ "id", "name", "kind", "prefix", "createdAt", "updatedAt" }, ...]}`.

#### POST /api/admin/libraries

- Access: admin.
- Body:
  - `name` (string, required, 1 to 100 characters after trimming).
  - `kind` (`"book"`, `"sermon"`, `"music"` or `"podcast"`, required).
  - `bookLayout` (optional, legacy). `{ "kind": "book", "bookLayout": "sermons" }` (sent by older clients) is stored as
    kind `sermon`; `sermons` on `music` or `podcast` is `400 invalid_book_layout`. Responses carry `bookLayout`,
    always `folders`.
  - `prefix` (string, required). A key prefix in the media bucket. It must not start with `/`, must not be
    empty, and must not contain `.` or `..` parts. It is stored with a trailing `/`.
- Response: `201 {"library": {...}, "warnings": []}`. The warnings come from a read-only check of the
  bucket. They say, for example, that no objects exist under the prefix. The library is created anyway.
- Errors: `400 invalid_prefix`, `400 invalid_name`, `409 name_taken`, `409 prefix_overlap`, `400 invalid_request`.

#### PATCH /api/admin/libraries/:id

- Access: admin.
- Path: `id`.
- Body (at least one field): `name`, `kind`, `prefix`. Same rules as POST, except that **the kind cannot change**: a
  library's type is set when it is created. A `kind` different from the library's, `bookLayout: "sermons"` on a book
  library or `bookLayout: "folders"` on a sermons library sent without `kind` (what older clients sent to flip the type) is
  `400 kind_immutable`, nothing is stored and no scan is queued. Sending the current kind, or the matching no-op
  `bookLayout`, succeeds; with `kind` given the pair resolves as on create, so echoing a library's own
  `{ kind, bookLayout }` (for example `sermon` + `folders`) is a no-op. Why: switching regroups the files into different items (new ids), so progress, downloads and
  pins would not carry over. To change type, remove the library and add the folder again. (The one-off upgrade of
  existing sermons libraries, migration 0032, converted in place and kept ids; see docs/SERMONS.md.)
- Response: `200 {"library": {...}, "warnings": [...]}`. `warnings` is filled only when `prefix` changed.
- A podcast library that has shows or preserved episode files keeps its `kind` and `prefix`: changing
  either returns `409 library_in_use`. Rename it, or remove the shows first.
- Errors: `404 library_not_found`, `400 invalid_name`, `400 invalid_prefix`, `409 name_taken`,
  `409 prefix_overlap`, `409 library_in_use`, `400 invalid_request`.

#### DELETE /api/admin/libraries/:id

Deletes the library from SoundBucket. Objects in the bucket are never read, written or deleted by this call.

- Access: admin. Any library can be deleted, whoever created it.
- Path: `id`.
- Response: `200 {"ok": true}`, plus `warnings` when ledger rows remain (owned libraries only; see below).
- Errors: `404 library_not_found`.
- Effect on the database: foreign-key cascades remove the library's files, items (books, chapters, tracks, podcasts,
  episodes, podcast follows), scan runs and grants. For a library an admin created (no owner), the rows with no
  foreign key are removed as well: progress and play history for its items, episodes and tracks, bookmarks, and
  playlist entries for its tracks, plus its rows in the search indexes (`item_search`, `music_search`,
  `podcast_search`). Playlists themselves stay. For an owned library the delete is the same as before: the cascades
  only, so progress and search rows can remain.
- Errors also: `409 purge_in_progress` while a purge of the library is running.
- The web delete prompt offers two choices: **Remove from SoundBucket** (this call) and **Delete files too** (the purge
  routes below). Either way the person types the library's name to enable the button.

#### Library removal and purge (admins, and owners for their own library)

These four routes serve the web delete prompt. A server admin may use them on any library, an owner on their own
library. Anyone else gets `404 not_found` (`403 purge_forbidden` for someone who already has a grant on it, because
they can see it exists). `Cache-Control: no-store` as everywhere.

`GET /api/libraries/:id/removal` returns what the prompt needs and never touches the bucket:

```json
{
  "library": {"id": "…", "name": "Classics", "kind": "book", "owned": false},
  "purge": {"available": true, "reason": null, "objects": 42, "bytes": 3221225472, "skipped": 0, "uploadsActive": 0},
  "state": null,
  "warnings": []
}
```

- `purge.available` is false when purge must not be offered; `reason` is then `read_only` (`SB_S3_READ_ONLY`),
  `not_writable` (the prefix is outside every write scope: under staging, `_system/` or the backups prefix) or
  `overlap` (it shares a location with another library). `objects` and `bytes` count only objects SoundBucket has a row
  for under the library prefix (its `files` rows, including podcast preserved copies, plus live upload-ledger rows,
  each key once). `skipped` is the number of known rows whose key is outside the prefix; they are never deleted.
  `uploadsActive` counts open upload sessions into the library; a purge is refused while it is above zero.
- `state` is null, or the library's earlier purge: `{state: "running" | "purge_failed", jobId, total, deleted,
  remaining, failedObjects, error}` with `total`, `deleted` and `remaining` as `{objects, bytes}`.

`DELETE /api/libraries/:id` removes the library from SoundBucket (database rows only, the same as the admin route
above, including its database effects). Response `200
{"ok": true}` plus `warnings`. `409 purge_in_progress` while a purge runs.

`POST /api/libraries/:id/purge` deletes the library's known files from storage, then the library. It starts a
background job and returns `202 {"purge": Progress}` at once. Calling it again on a library in `purge_failed` retries
with what is left.

- Body (optional): `{ "confirmName": "<library name>" }`. When present it must equal the library's current name
  exactly, else `400 confirm_name_mismatch` and nothing is started. When absent the purge runs as before (the released
  Android app sends no body). Newer clients should send it; making it required is planned for a later release.
- Errors: `404 not_found`, `403 purge_forbidden`, `409 storage_read_only`, `409 purge_prefix_overlap` (the prefix
  overlaps another library, or contains/sits in one), `409 purge_not_writable` (under the backups prefix, upload
  staging, the user-library root or `_system/`), `409 purge_uploads_active`, `409 purge_in_progress`. A Drive library is always `409 purge_not_writable`.

`GET /api/library-purges/:jobId` returns `200 {"purge": Progress}` for the person who started it or any admin (else
`404`). Poll it about once a second. Jobs of finished purges stay readable for an hour; the database copy of a
failed one lasts until the library is deleted or purged again.

```json
{"purge": {"jobId": "…", "libraryId": "…", "libraryName": "Classics", "state": "running",
  "total": {"objects": 42, "bytes": 3221225472}, "deleted": {"objects": 10, "bytes": 800000000},
  "remaining": {"objects": 32, "bytes": 2421225472}, "failedObjects": 0, "error": null,
  "startedAt": 1762760000000, "updatedAt": 1762760004000}}
```

`state` is `running`, `done` (the library is gone) or `purge_failed` (the library is kept; `remaining` is what is
still in storage; `error` is `storage_error`, `storage_refused_some_objects`, `interrupted` or `internal_error`).
`GET /api/admin/libraries` adds `purge` (the same shape as `state` above, or null) to each library.

How a purge is made safe:

- It deletes only keys SoundBucket has a row for, and only keys under the library's own prefix. It never lists the
  bucket to find more, so unknown objects in the folder stay.
- It deletes with `DeleteObjects` in batches of up to 1000, retrying each batch up to three times (only the failing
  keys on a retry). The `uploads` client's write-scope guard checks every key of the batch against the live library
  prefixes (staging and `_system/` never pass).
- Rows are removed only after their objects are confirmed deleted, batch by batch. Purged upload-ledger rows are
  marked deleted (`user` or `admin`), which releases the uploader's quota at once; purged podcast preserved copies stop
  counting against their adder because their `files` rows go. The library row is removed last, and only when every
  known object is gone.
- A purge that cannot finish leaves the library as `purge_failed`. A server restart turns a running purge into
  `purge_failed` (`interrupted`). New uploads into a library with a purge state get `409 library_purging`.
- Audit: `library.purge` with `{libraryId, name, userOwned, objects, bytes, jobId}` (the actor is the admin or owner),
  and `library.purge_failed` with `{libraryId, deleted, failed, remaining, jobId}`. No keys, bucket or prefix.

### Grants

Only server admins can change grants. A library admin cannot grant access.

#### GET /api/admin/libraries/:id/grants

- Access: admin.
- Path: `id`.
- Response: `200 {"grants": [{ "libraryId", "userId", "role", "canDownload", "grantedBy", "createdAt" }, ...]}`.
- Errors: `404 library_not_found`.

#### GET /api/admin/libraries/:id/grants/:userId

- Access: admin.
- Path: `id`, `userId`.
- Response: `200 {"grant": {...}}`.
- Errors: `404 library_not_found`, `404 grant_not_found`.

#### PUT /api/admin/libraries/:id/grants/:userId

Creates or replaces a grant.

- Access: admin.
- Path: `id`, `userId`.
- Body:
  - `role` (`"listener"` or `"library_admin"`, required).
  - `canDownload` (boolean, default `true`).
- Response: `200 {"grant": {...}}`.
- Errors: `404 library_not_found`, `404 user_not_found`, `400 invalid_request`.

#### DELETE /api/admin/libraries/:id/grants/:userId

- Access: admin.
- Path: `id`, `userId`.
- Response: `200 {"ok": true}`.
- Errors: `404 library_not_found`, `404 grant_not_found`.

### Audit log

#### GET /api/admin/audit

Lists audit events, newest first. Use `nextBefore` to get the next page.

- Access: admin.
- Query (all optional):
  - `limit` (integer, 1 to 200, default 50).
  - `before` (integer). Return events with an id lower than this. Use the `nextBefore` value.
  - `action` (one of the action names below).
  - `targetUserId` (string).
- Response:

```json
{
  "events": [
    {
      "id": 412, "at": 1767225600000, "actorUserId": "...", "targetUserId": "...",
      "action": "login.ok", "ip": "10.0.0.5", "details": { "kind": "web" }
    }
  ],
  "nextBefore": 388
}
```

`nextBefore` is `null` on the last page. `actorUserId` is `null` for anonymous actions and for CLI actions.
CLI actions have `details.actor` set to `"cli"`.

Action names:
`login.ok`, `login.fail`, `mfa.ok`, `mfa.fail`, `logout`, `setup`, `password.change`, `password.reset`,
`password.reset.create`, `totp.begin`, `totp.enrol`, `totp.disable`, `totp.reset`, `recovery.use`,
`recovery.regenerate`, `stepup.ok`, `stepup.fail`, `session.revoke`, `user.create`, `user.update`, `user.disable`, `user.enable`,
`invite.create`, `invite.accept`, `invite.revoke`, `library.create`, `library.update`, `library.delete`,
`grant.set`, `grant.remove`, `rate_limit`, `podcast.add`, `podcast.update`, `podcast.remove`, `episode.pin`, `share.create`, `share.revoke`, `share.cache_clear`. The podcast
events carry the library id, podcast id and the feed host in `details`, never the feed URL.

- Errors: `400 invalid_request` (for example, `limit` out of range or an unknown `action`).

---

# Uploads, quotas and user libraries (phase 5)

All routes need a session (not a restricted one). Every response is `Cache-Control: no-store`. No response
contains a bucket name, a key, an ETag or a prefix; folders are library-relative (`Homer/The Odyssey/`). The
only exception stays the library `prefix` on the admin library routes.

**Read-only wins.** With `SB_S3_READ_ONLY=true`, `POST /api/uploads`, `PUT .../parts/:n`, `POST .../complete`,
`POST /api/libraries` and every delete below answer `409 storage_read_only` before anything is written. Reads
(`GET /api/uploads`, `GET /api/uploaded`, `GET /api/me`) keep working and report `available: false`.

## Additions to existing responses

- `GET /api/me` and `GET /api/libraries`: each library gains `canUpload` (the *right*: server admin, library
  admin, or `can_upload`; quota is a separate gate) and `owned` (user-created by the caller). `GET /api/me`
  also returns
  `quota: {maxLibraries, ownedLibraries, maxStorageBytes, usedBytes, unlimited}` (`null` in a restricted
  session; admins get `unlimited: true` and `null` maxima) and
  `uploads: {available, unavailableReason (read_only|disabled|null), canCreateLibraries, createUnavailableReason
  (read_only|disabled|not_configured|no_allowance|limit_reached|null), chunkBytes, maxFileBytes, maxFiles}`.
- `GET /api/admin/users`, `GET/PATCH /api/admin/users/:id`: `maxLibraries`, `maxStorageBytes`, `usedBytes`,
  `ownedLibraries`. `PATCH` accepts `maxLibraries` (0 to 1000) and `maxStorageBytes` (0 to 2^50), audited as
  `user.update` with old and new values.
- `POST /api/admin/invites` accepts `maxLibraries`, `maxStorageBytes` and `grants[].canUpload`; `GET` returns
  them; accepting copies the two numbers to the new user (a `makeAdmin` invite ignores them). The public
  `GET /api/invites/:code` is unchanged and never shows allowances.
- `PUT /api/admin/libraries/:id/grants/:userId` accepts `canUpload`; grant responses return it.
  `GET /api/admin/libraries` rows gain `owner: {id, username} | null`. `DELETE /api/admin/libraries/:id` adds
  `warnings: ["N uploaded objects (X) stay in the bucket and still count against <username>"]` when ledger rows
  remain (deleting a library never touches bucket objects and never frees quota).
- Scan runs gain `trigger: "upload"` and `scope: string[] | null` (library-relative folders of a targeted
  scan; the admin scan list shows a "folder scan").

## POST /api/uploads

Body `{libraryId, files: [{name, size}], hints?}`; hints are `{author?, title?, series?, sequence?, narrator?,
year?, artist?, album?}` (trimmed strings up to 200 characters; unknown keys are `400`). A session is one batch
for one library: for a book library the whole session is one book, for a sermons library every audio file is its own sermon (placed as `Preacher/[Series/]file`, preacher from the `author` hint, series from the `series` hint), for a music library files are filed by their
tags. Checks, in order: read-only and kill switch, rate limit, library and permission, open-session cap,
per-file validation, quota (`used + reserved + declared <= max`, admins skip it), then the rows are created.
Nothing is written to the bucket yet. `201 {upload: UploadSession}`.

```
UploadSession {id, libraryId, status: open|completing|complete|partial|failed|aborted|expired, chunkBytes,
               declaredBytes, createdAt, updatedAt, expiresAt, hints, scan: null|pending|running|done|failed,
               files: UploadFile[]}
UploadFile    {id, name, kind: audio|cover, size, chunkCount, status: pending|uploading|uploaded|verifying|
               committed|rejected|cancelled|expired, rejectCode|null, receivedParts?: number[],
               folder: string|null, itemId: string|null}
```

## GET /api/uploads, GET /api/uploads/:id

`?status=open|completing|finished|all` (default `open`), `?limit=` (1 to 50, default 20); admins may add `?all=1`.
`GET /api/uploads/:id` is the resume call: files in `uploading` carry `receivedParts` from the bucket's own
list of parts. Another user's session is `404`.

## PUT /api/uploads/:id/files/:fileId/parts/:n

Raw body, `Content-Type: application/octet-stream`, `Content-Length` required and exactly the expected length
(`chunkBytes`, or the remainder for the last part). Streamed into the storage, never buffered. Parts may arrive
in any order and in parallel; sending a part again replaces it. `200 {part, bytes}`.
Errors: `400 bad_part_size`, `413 part_too_large`, `408 upload_stalled` (no byte for 60 s), `429
too_many_uploads` (with `Retry-After: 5`), `502 part_corrupt` and `502 storage_error` (retry the part).

## POST /api/uploads/:id/complete

`202 {upload}`; the commit runs in the background (probe, place, copy, clean up, targeted scan). Poll
`GET /api/uploads/:id` until `status` is terminal and `scan` is `done` or `failed`. Files that were not fully
uploaded are `cancelled`. Per-file reject codes: `unsupported_type`, `not_audio`, `not_image`,
`unplayable_codec`, `probe_failed`, `size_mismatch`, `incomplete`, `destination_exists`, `duplicate_cover`,
`ambiguous_cover`, `quota_exceeded`, `storage_error`. Nothing is ever overwritten.

## DELETE /api/uploads/:id, DELETE /api/uploads/:id/files/:fileId

`204`. Abort a session (or cancel one file): the multipart upload and staged object are removed and the
reservation is freed. Idempotent. Committed files are untouched. Admins: `DELETE /api/admin/uploads/:id`.

## GET /api/uploaded, DELETE /api/uploaded/groups/:id, DELETE /api/uploaded/objects/:id

`GET ?library=&limit=&offset=` returns `{groups: [{id, libraryId, folder, title, itemId, files, bytes, uploadedAt,
uploader?, canDelete}], total}`. A group is what one session put into one folder. `uploader` is shown only to
library admins and server admins. Delete returns `200 {deleted, failed: [{id, code}], freedBytes}`; quota is
freed at once and a targeted scan follows. Only objects SoundBucket itself published can be deleted
(pre-existing files never can). Anything the caller may not see is `404`; repeating a delete is `200` with
`deleted: 0`.

## POST /api/libraries, PATCH /api/libraries/:id

`POST {name, kind: "book"|"sermon"|"music"}` creates a user library (needs `max_libraries > owned` and
`SB_USER_LIBRARY_PREFIX`): `201 {library}`. The owner becomes its library admin. `PATCH {name?}` renames. The type is fixed at creation: `kind` or the legacy `bookLayout` are accepted only when they
name the current type; anything else is `400 kind_immutable` (see the admin PATCH)
(owner or server admin; others `404`). Owners cannot delete their library, and sharing stays admin-only.

## GET /api/admin/uploads

`{readOnly, enabled, lifecycle: rules|none|unsupported|unknown, uploads: [UploadSession + {user, libraryName}]}`:
open sessions of everyone. `lifecycle` is informational (the bucket lifecycle rule is documented, never installed).

## New error codes

| Status | Code | Meaning |
| --- | --- | --- |
| 409 | `storage_read_only` | The media storage is read-only |
| 409 | `uploads_disabled` | `SB_UPLOADS_ENABLED=false` |
| 409 | `user_libraries_disabled` | `SB_USER_LIBRARY_PREFIX` is not set |
| 409 | `library_limit` | The user already owns `max_libraries` libraries |
| 409 | `upload_limit` | Too many open sessions |
| 409 | `upload_unavailable` | The library's prefix overlaps staging or the user-library root; an admin must fix it |
| 409 | `upload_closed`, `file_closed` | The session or file no longer accepts parts |
| 403 | `upload_forbidden` | Visible library, but the user may not upload |
| 400 | `unsupported_library_kind` | Podcast library |
| 413 | `quota_exceeded` | `details: {maxBytes, usedBytes, reservedBytes, requestedBytes}` |
| 413 | `part_too_large` | Body longer than the expected part |
| 400 | `bad_part_size` | `Content-Length` missing or not the expected length |
| 400 | `unsupported_type`, `too_many_parts`, `too_many_files`, `file_too_large` | Validation at session start |
| 408 | `upload_stalled` | No bytes for 60 s |
| 429 | `too_many_uploads` | Concurrent part limit; see `Retry-After` |
| 429 | `rate_limited` | `upload_start` 20 per 15 min per user, `upload_read` 300 per min per session, `library_create` 10 per hour |
| 502 | `part_corrupt`, `storage_error` | Bad checksum or storage error; retry the part |

# Google Drive (phase 6): connections

Routes of `routes/drive.ts`. All need a session (except the OAuth callback, which is authenticated by its `state`), answer `Cache-Control: no-store` and are `404` for anything
that belongs to another user. **No response contains a secret, a Google URL, a file or folder id or the
account's permission id.** Covers connecting and the Drive-specific library routes; playback, scanning,
uploads and sharing follow. The Picker routes (`picker-token`, `drive/picks`)
are **not built**.

A user may connect Drive when `SB_DRIVE_ENABLED=true` **and** the user has the *can connect Google Drive* flag
(admins always do). Without the flag `POST` routes answer `403 drive_not_allowed`.

## Additions to existing responses (drive)

- `GET /api/me` gains `drive: {enabled, canConnect, connections}` (connections that are not `revoked`).
- `GET /api/admin/users`, `GET/PATCH /api/admin/users/:id` return `canUseDrive` (bool) and `maxDriveLibraries`
  (`null` = the server default `SB_DRIVE_MAX_LIBRARIES_PER_USER`). `PATCH` accepts both (`maxDriveLibraries`
  0 to 50 or `null`), audited as `user.update` with old and new values. `POST /api/admin/users` accepts them.
- `POST /api/admin/invites` accepts `canUseDrive` and `maxDriveLibraries`; `GET` returns them; accepting copies
  them to the new user (a `makeAdmin` invite ignores them: admins always may). The public
  `GET /api/invites/:code` never shows them.

## GET /api/drive/status

Any user. `{enabled, canConnect, modes: ("byo"|"service_account"|"server")[], serverApp: {available, scopeLevel:
"file"|"read"|"write"} | null, redirectUri, maxLibraries: number | null, ownedLibraries, readOnly,
pickerAvailable, browse}`. `browse` is true whenever Drive is enabled; it lets the PWA detect a server that has the
folder browser. `modes` is empty and `serverApp` null when the user cannot connect. `redirectUri` is
`<SB_PUBLIC_URL>/api/drive/oauth/callback`: register exactly this in Google Cloud for modes A and C. `pickerAvailable`
is true only when both Picker keys are set, and nothing uses it yet (no Picker route).

## POST /api/drive/connections

Rate limited (`drive_connect`, 10 per hour per user, shared with authorize, test and folder check). Body
`{mode, label?, scopeLevel?: "read"|"write", clientId?, clientSecret?, serviceAccountKey?}`.

- `byo`: `clientId` (`...apps.googleusercontent.com`) and `clientSecret` are required (`400 invalid_client`).
  `scopeLevel` `read` (default, `drive.readonly`) or `write` (`drive`).
- `server`: no client or key fields (`400 invalid_request`); the scope is fixed by `SB_DRIVE_APP_SCOPE`
  (`scopeLevel` is ignored and the response says what will be requested).
- `service_account`: `serviceAccountKey` is the key JSON as a string or object, up to 16 KB. Only
  `client_email` and `private_key` are kept; the key's own `token_uri` is ignored. A token is requested at once
  to prove the key; `400 invalid_service_account_key` with `details.reason` one of `too_large`, `not_json`,
  `oauth_client_json`, `not_service_account`, `bad_email`, `bad_private_key`, `key_rejected`. The connection is
  `connected` on success. The service-account e-mail (`saEmail`) is shown so the user knows whom to share with.

`201 {connection}`: `{id, mode, label, scopeLevel: "read"|"write"|"file", status: pending|connected|
needs_reconnect|revoked|error, statusDetail, lastErrorCode, accountEmail, saEmail, connectedAt, lastOkAt,
libraries: [{id, name}], scopes: ("drive.readonly"|"drive"|"drive.file")[], redirectUri}`. Modes A and C start
`pending`: continue with authorize. Errors: `409 drive_disabled`, `403 drive_not_allowed`,
`409 drive_mode_unavailable`, `400 invalid_request`.

## POST /api/drive/connections/:id/authorize

Body `{replaceAccount?: bool, client?: "web" | "app"}`. Modes A and C only. `client` (default `web`) is stored with
the state and picks where the callback sends the browser (below): the native app passes `"app"` and opens `authUrl`
in a Custom Tab. Returns `{authUrl}`: send the browser there. The server
makes a 256-bit `state` and a PKCE verifier (S256), keeps them for 10 minutes (one pending authorisation per
connection), and asks for `access_type=offline`, `prompt=consent`, `include_granted_scopes=false` and exactly the
scope of the connection. Used to **reconnect** too; a reconnect must use the same Google account unless
`replaceAccount` is true. `409 drive_revoked` for a disconnected own-client connection (its secret is gone;
create a new one). Rate limited.

## GET /api/drive/oauth/callback?code&state (or ?error)

The browser lands here from Google. A public route: the `state` is the credential. It is 256 random bits, stored only
as a hash, single use (taken and deleted in one statement, so the row is gone whatever the outcome), bound to one user
and connection, valid for 10 minutes, and the code is redeemed with its PKCE verifier. On top of that:

- A `web` state needs the owner's session as before (the cookie is `SameSite=Lax`, which is sent on this top-level
  GET).
- An `app` state works without a session, because the Custom Tab that finishes the flow does not share the app's
  bearer token.
- Any session (cookie or bearer) of a different user is refused, and so is a state whose owner was disabled or is held
  back by the TOTP policy.

Otherwise the answer is `400 oauth_state_invalid`, with no redirect. A valid state always answers `302`:

- A `web` state goes to `/library/drive/connect?connection=<id>&result=ok|denied|error[&reason=<code>]`, and the
  connection is committed as before.
- An `app` state is **not committed** at the callback. The person who finishes a flow in a browser is not proven to be
  the owner: a member could send their `authUrl` to someone else. When the grant passes every check (refresh token,
  scopes, `about`, account match), it is sealed in `drive_oauth_pending` and the browser goes to
  `<app return>?connection=<id>&result=pending&confirm=<code>`. `<app return>` is the verified App Link
  `SB_PUBLIC_URL/app/drive/connected` when `SB_ANDROID_CERT_SHA256` is set, so only the app signed with that
  certificate receives the code, and the custom scheme `soundbucket://drive/connected` otherwise. The app then calls
  `POST /api/drive/connections/:id/confirm` with its own session. Failures go to the same URL with
  `result=denied|error&reason=<code>` and no `confirm`.
- No Google code, state or token is ever in the URL. The confirm code is useless without the owner's session.

A `400` is not redirected, so the app treats a Custom Tab that closes without the redirect as a failed attempt. Audit
rows (`drive.connect`, `drive.reconnect`, `drive.credential_failed`) name the state's owner as the actor and carry
`details.client`. For an app flow, `drive.connect` and `drive.reconnect` are written at the confirm step.
`denied` is Google's `access_denied`. `reason` is one of `oauth_denied`, `no_refresh_token` (remove SoundBucket under
Google Account, Security, Third-party access, then retry), `scope_insufficient` (the user unticked a permission; the
new grant is revoked), `account_mismatch` (a different Google account than before; reconnect with `replaceAccount`),
`exchange_failed`, `client_invalid`, `client_unavailable`, `upstream`, `secret_key_changed`, `bad_callback`,
`drive_not_allowed` (the user's flag was switched off after the flow started). `409 drive_disabled` when
`SB_DRIVE_ENABLED=false`. The spec's `drive_scope_insufficient` and `oauth_denied` 400 codes are not used: these
outcomes are redirect reasons, not API errors.
The reason is also stored as the connection's `lastErrorCode`. On success the refresh token is sealed and the
account e-mail is stored; for mode C with `drive.file` the app-created `SoundBucket` folder is found or created.
Rate limited per IP (`drive_callback`, 30 per 15 min).

## POST /api/drive/connections/:id/confirm

The last step of an app-started flow (`client: "app"`). Body `{code}`, the `confirm` value from the callback
redirect. Any session (bearer or cookie) of the connection's owner.

- The code is 256 random bits, stored only as a hash, valid for 5 minutes, and single use. It is taken and deleted in
  one statement, so a wrong attempt burns it. It is bound to the owner and to this connection.
- A missing, replayed, expired or mismatched code, or one presented by another user, is
  `400 oauth_confirm_invalid`, and the pending grant is discarded.
- Then the grant is committed exactly as a web callback commits it: the refresh token is sealed and the account
  e-mail stored, the same-account rule applies unless `replaceAccount` was asked at `authorize`, the mode C
  `SoundBucket` folder is found or created, and the same audit rows are written with `details.client: "app"`.
- Response `200`: `{result: "ok", reconnected, replacedAccount, connection}` or
  `{result: "error", reason: "account_mismatch" | "secret_key_changed", connection}`.
- Other errors: `403 drive_not_allowed` and `409 drive_disabled` (the grant is discarded), `409 drive_revoked`, and
  `429` (`drive_callback`, per IP).
- Until it is confirmed, the grant is nowhere on the credential, so it cannot be used. A grant that is not confirmed is
  deleted when it expires (at the confirm attempt, or by the hourly Drive janitor). When it was a first connect, it is
  also revoked at Google. A reconnect's grant is not revoked, because Google revokes per client and account, which
  would also kill the stored grant. A newer attempt replaces an older pending grant, and a disconnect deletes it.

## GET /api/drive/connections, GET /api/drive/connections/:id

Own connections only (`404` otherwise): `{connections: [Connection]}` / `{connection}`. Every Connection carries
`owner: {id, username}`. `GET /api/drive/connections?all=1` is admin only (`403 admin_required` otherwise) and returns
every user's connections (owner set on each); admins may also rename and disconnect those (audited `drive.rename` /
`drive.disconnect_admin`).

## POST /api/drive/connections/:id/test

One `about.get` through the stored credential; refreshes the stored status. `200 {connection}`.
`409 drive_needs_reconnect` with `details.reason` `grant_revoked`, `client` or `secret_key_changed` (the
connection is now `needs_reconnect`). `503 drive_rate_limited`, `502 drive_upstream_error`. Rate limited.

## PATCH /api/drive/connections/:id

Rename a connection. Body `{label}` (trimmed, 1 to 200 characters; `400 invalid_request` otherwise). Owner, or an
admin; anyone else gets `404`. Works for every status (including `revoked`) and even when `SB_DRIVE_ENABLED=false`.
Rate limited (`drive_connect`). Audited `drive.rename` (the label is never written to the audit log).
`200 {connection}`.

## DELETE /api/drive/connections/:id

Owner, or an admin (audited `drive.disconnect_admin`). Works even when `SB_DRIVE_ENABLED=false`. Revokes at
Google (best effort), then overwrites and nulls the stored secrets and drops cached tokens. If no library uses the
connection the row is deleted, so it leaves the list. Otherwise it is kept as `revoked`, and the libraries that
used it are kept and become unplayable ("Disconnected"). `200 {revoked: bool, affectedLibraries: [{id, name}],
affectedGrantees: [{username}]}`.

## GET /api/drive/connections/:id/folders

The folder browser. Query `parent` (required: `root`, `shared` or a Drive folder id) and `pageToken` (optional, opaque,
at most 2048 characters). Owner only: anyone else, admins included, gets `404`. Works for every mode.

- `parent=root`: for `byo` and `server` the folders in My Drive; for `service_account` the folders shared with the
  account.
- `parent=shared`: the user's Shared drives (a read-only `drives.list` call). Each entry has `kind: "shared_drive"`, and
  its `id` is the `parent` for the next call.
- A folder id: its sub-folders. Not trashed, folders only, sorted by name, 200 per page.

`200 {parent: {id, name} | null, entries: [{id, name, kind: "folder"|"shared_drive"}], nextPageToken: string | null,
sharedDrivesAvailable: boolean}`. `parent` is null for `shared`. `sharedDrivesAvailable` is false when a service
account cannot list Shared drives (the PWA hides that tab). Folder names are user data: returned, never logged.

Errors: `409 drive_needs_reconnect` (the connection is not `connected`), `409 drive_browse_unavailable` (`server` mode
with the `file` scope cannot see the user's folders), `400 drive_folder_invalid` (a bad `parent`, or a folder that is
missing, trashed or not visible to this connection), `404 connection`, `429 rate_limited` (`drive_browse`, 120 per
hour per user).

## POST /api/drive/folders/check

Body `{connectionId, folder}` where `folder` is a Drive folder URL or id. Creates nothing.
`{name, driveType: "my"|"shared", writable, podcastAllowed, writeBlockedReason: null | "read_only_scope" | "server_read_only" |
"service_account_needs_shared_drive" | "folder_read_only"}`. `400 drive_folder_invalid` (not a folder, trashed,
not found or not visible to this connection, or with `drive.file` not the app-created `SoundBucket` folder) and
`400 drive_folder_not_allowed` (`root` or the whole My Drive: "choose a folder just for your audio"). Mode C with
`drive.file` and no folder named: the app's own `SoundBucket` folder is found or created; on a read-only server it is
only found, otherwise `409 server_read_only`.

`podcastAllowed` is true when a podcast library can be made here (the folder is writable). It may be absent on older servers: do not offer Podcasts then.

## POST /api/libraries with `source` (a library on Drive)

Body `{name, kind: "book"|"sermon"|"music", source: {type: "gdrive", connectionId, folder?}}`. `folder` is a Drive folder
URL or id; it is required except for a mode C connection with the `drive.file` scope, where SoundBucket uses (or
creates, once) its own `SoundBucket` folder. For any other connection, including a `server` connection with a broad
scope (`readonly` or `full`), an empty or missing `folder` is `400 drive_folder_invalid` ("Choose a folder."). Any user with *can connect Google Drive* may call it; no S3 gate,
quota or `max_libraries` applies, only `SB_DRIVE_MAX_LIBRARIES_PER_USER` (`409 drive_limit`). `404` unless the
connection is the caller's own; `409 drive_needs_reconnect` unless it is `connected`; folder checks as in
`folders/check`. `201 {library}` with `storageType: "gdrive"`; the first scan starts at once. The library prefix
is virtual (`drive/<id>/`) and never sent to Google; no response carries a folder id, file id or Google URL.

**Podcast libraries on Drive.** `kind` may also be `"podcast"` with a Drive `source`. The folder must be writable,
because saved copies go into it. Otherwise: `409 drive_podcast_needs_write` ("Podcasts are saved into the folder, so
SoundBucket needs permission to add files there. Reconnect with uploads allowed, or pick a folder you can write to.").
`POST /api/libraries` with kind `podcast` and no Drive source is refused as before. A Drive podcast library is never
scanned or synced, so files someone drops into the folder are ignored. `POST /api/libraries/:id/scan` answers
`400 unsupported_library_kind`. Saved copies live at `<show> [hex]/<date> <title> [hex].<ext>` inside the folder.
`DELETE /api/libraries/:id` still removes database rows only and never touches Drive.

`GET /api/libraries` marks Drive libraries with `storageType: "gdrive"` (the field is absent for S3 libraries).

## GET /api/libraries/:id/drive

Owner or server admin (everyone else `404`). `{status, statusDetail, accountEmail, rootName, scopeLevel, writable,
writeBlockedReason, lastScanAt, lastChangesAt, nodes}`: `status` is the credential's (`connected`,
`needs_reconnect`, `revoked`, ...), `nodes` the size of the cached tree.

## DELETE /api/libraries/:id (S3 and Drive libraries)

Owner or server admin. For a Drive library it answers `204`, removes the library's rows, cached tree and cached blocks,
and is audited as `library.delete` with `storageType: "gdrive"`. **Nothing in Drive is touched.** Without a Drive
service on the server it answers `409 drive_disabled`. An S3 library gets the removal described above (`{"ok": true}`).
Purge is never offered for a Drive library: its files live in the owner's Drive, so `POST /api/libraries/:id/purge`
answers `409 purge_not_writable` and `GET /api/libraries/:id/removal` reports `purge.available: false`, `reason: "not_writable"`.

## Scanning a Drive library

`POST /api/libraries/:id/scan` works as before (`{full: true}` re-lists the whole folder). Drive libraries are
refreshed from Google's changes feed every `SB_DRIVE_POLL_SECONDS` (jittered), by the weekly full run
(`SB_DRIVE_FULL_SCAN_CRON`) and when a played file changed. Runs report `trigger`: `poll`, `manual`, `full`, `upload`
(or `schedule`/`startup` for S3). A refresh that cannot run fails the run with a plain `error` ("Google Drive needs
to be reconnected", "this Drive folder has more than N audio and image files") and changes nothing.

## Playing a Drive library

Drive has no presigned URLs. For a Drive library the stream endpoints return **same-origin proxy URLs**
(`url` in `GET /api/tracks/:id/stream` and `POST /api/tracks/streams`, `files[].url` in `GET /api/items/:id/stream`):

- `GET /api/media/items/:id/files/:fileId` and `GET /api/media/tracks/:id`: the bytes, inline, with `Accept-Ranges`,
  single `Range` and `If-Range` (`206`, `416`), `ETag` (the file's md5) and `Cache-Control: no-store`. Session
  required; `can_download` is not (it is for the `/download` routes, which work for Drive too).
  Served through the **owner's** Google credential; a grantee never sees account data or Google errors.
- `429 too_many_streams` (`Retry-After: 3`): `SB_DRIVE_MAX_STREAMS_PER_USER` client streams, or
  `…_PER_LIBRARY`/`…_GLOBAL` upstream reads, reached. A cache hit takes no upstream slot.
- `409 drive_needs_reconnect` for the owner and admins; `503 library_unavailable` (`Retry-After: 60`) for a
  grantee ("the owner needs to reconnect").
- `503 drive_rate_limited` (Google rate or daily limit; the daily limit pauses the credential for 30 minutes),
  `503 drive_download_quota` (that file, for one hour), `502 drive_upstream_error`, `422 item_unplayable`.
- `409 stale_item` when the file's md5 no longer matches the scanned one (rescan).

## Drive error codes

| Status | Code | Meaning |
| --- | --- | --- |
| 409 | `drive_limit` | The user owns the maximum number of Drive libraries |
| 429 | `too_many_streams` | Concurrent Drive streams over a cap; `Retry-After: 3` |
| 503 | `library_unavailable` | A grantee's view of a library whose owner must reconnect |
| 422 | `item_unplayable` | Google will not serve the file (abusive or not downloadable) |
| 409 | `drive_disabled` | `SB_DRIVE_ENABLED=false` |
| 409 | `drive_podcast_needs_write` | Creating a podcast library on a folder SoundBucket cannot write to |
| 409 | `drive_read_only` | A podcast write on a Drive library while Drive writes are off, or the connection is read-only or disconnected |
| 403 | `drive_owner_only` | A podcast write or trash on a Drive library by someone other than its owner (admins included) |
| 403 | `drive_not_allowed` | The user does not have the *can connect Google Drive* flag |
| 409 | `drive_mode_unavailable` | The mode is not in `SB_DRIVE_MODES` (or `server` has no client configured) |
| 409 | `drive_needs_reconnect` | The connection is not `connected`; `details.reason`: `grant_revoked`, `client`, `secret_key_changed` |
| 409 | `drive_revoked` | Disconnected own-client connection cannot be re-authorised |
| 409 | `server_read_only` | `SB_DRIVE_READ_ONLY` and the mode C `SoundBucket` folder does not exist yet |
| 404 | `connection`, `library`, `item`, `user_not_found`, `grant_not_found` | Not yours, not visible, or no such exact username or grant |
| 400 | `invalid_client`, `invalid_service_account_key`, `drive_folder_invalid`, `drive_folder_not_allowed`, `oauth_state_invalid` | Validation and OAuth |
| 503 | `drive_rate_limited`, `drive_download_quota` | Google is limiting; see `Retry-After` |
| 502 | `drive_upstream_error` | A transient Google failure after retries |
| 409 | `drive_browse_unavailable` | Folder browser on a `server` connection with the `file` scope |
| 429 | `rate_limited` | `drive_connect` 10 per hour per user, `drive_browse` 120 per hour per user, `drive_callback` 30 per 15 min per IP |

## Uploading into a Drive library

The Phase 5 upload routes (`POST /api/uploads`, `PUT …/parts/:n`, `POST …/complete`, `DELETE …`, `GET /api/uploaded`)
work unchanged for a library whose `storageType` is `gdrive`, with these differences:

- **No SoundBucket quota.** Bytes land in the owner's Google storage. `POST /api/uploads` skips the allowance
  gate, nothing is reserved, ledger rows do not count (`GET /api/me` `quota` is unaffected) and the session
  carries `quota: null`. `SB_S3_READ_ONLY` does not apply; `SB_DRIVE_READ_ONLY` does. The kill switch
  `SB_UPLOADS_ENABLED` still does.
- **Who:** the owner, server admins, and a grantee only when the owner granted `canUpload` **and** the server has
  `SB_DRIVE_ALLOW_SHARED_UPLOADS=true` (otherwise `403 upload_forbidden`).
- **Availability.** The library list carries `uploads: {available, reason}`. When uploads are impossible,
  `POST /api/uploads` is `409 drive_write_unavailable` with `error.details.reason` (nothing is created):
  `drive_disabled`, `drive_read_only`, `drive_needs_reconnect`, `drive_read_scope` (reconnect with "Read and
  upload"), `service_account_needs_shared_drive`, `folder_read_only`, `drive_storage_full` (sticky 10 minutes).
- **Chunks are strictly sequential per file** and `chunkBytes` is a multiple of 256 KiB. The session has
  `maxParallelParts: 1` (parts of *different* files may overlap up to `SB_UPLOAD_MAX_PARALLEL_PER_USER`). Part `n`
  must be `floor(receivedBytes / chunkBytes) + 1`: a lower `n` is answered `200` without being forwarded (a lost
  reply), a higher one is `409 part_out_of_order` with `error.nextPart`.
- **Resuming.** After `502 storage_error` (+`Retry-After`) `GET /api/uploads/:id` reports, per file in `uploading`,
  `receivedBytes` (what Google committed, in 256 KiB steps, so possibly inside a part) and `receivedParts` (whole
  parts). Re-send part `n`: the server discards the leading bytes Google already holds. `409 upload_restart` with
  `error.nextPart: 1` means Google forgot the session (expired); the file starts over from part 1.
- **Complete** probes the staged file through the loopback proxy, places it with the same rules as S3 (hints,
  tags, existing spelling wins, `destination_exists`) and **moves** it out of the hidden `.soundbucket-incoming`
  folder into place: metadata only, no second copy. Nothing is ever overwritten or permanently deleted.
- **Deleting uploads** (`DELETE /api/uploaded/…`) moves the files to the **Google Drive bin** (recoverable for about
  30 days; empty it in Drive to free space). Only files SoundBucket uploaded can be removed this way.

## Sharing a Drive library (owner)

Server admins use the existing `/api/admin/libraries/:id/grants` routes. The **owner of a Drive library** (and
admins) also have, with a session, `no-store`, and `404` for anyone else (nobody learns the library exists):

| Route | Notes |
| --- | --- |
| `GET /api/libraries/:id/grants` | `{grants: [{userId, username, role, canDownload, canUpload, createdAt}], allowSharedUploads}` (the owner's own grant is not listed) |
| `PUT /api/libraries/:id/grants/:username` | The path segment is the grantee's **exact username** (no browsing of users: `404 user_not_found`). Body `{canDownload?: true, canUpload?: false}`. The role is always `listener`. `canUpload: true` is `409 drive_shared_uploads_disabled` unless `SB_DRIVE_ALLOW_SHARED_UPLOADS=true`. Rate limited (`drive_share`, 30/hour/user). Audit `drive.share` |
| `DELETE /api/libraries/:id/grants/:userId` | Takes effect at once. `404 grant_not_found`. Audit `drive.unshare` |

Grantees stream through the owner's Google credential. They never see the credential, the account e-mail, a folder
id or a Google error text.

## Library list additions for Drive libraries

`GET /api/libraries` adds, for Drive libraries only: `storageType: "gdrive"`, `private` (no grants besides the
owner's), `sharedBy` (owner's username when it is not yours, else `null`), `uploads: {available, reason}` and, for
**server admins** looking at somebody else's library, `owner: {id, username}`. A grantee's `canUpload` is reported
as `false` unless the server allows shared uploads.

## Drive rate limits and metrics

`429 rate_limited` (with `Retry-After`) scopes counted in `sb_auth_rate_limited_total{scope}`: `drive_connect`
(10/hour/user: connection create, authorize, key upload, test), `drive_callback` (30 per 15 min per IP),
`drive_scan` (6/hour/library: manual rescans), `drive_share` (30/hour/user). `sb_drive_upload_parts_total{outcome}`
(`ok`, `duplicate`, `out_of_order`, `upstream_error`, `restart`) and `sb_drive_write_refused_total` (write-guard
hits: a bug or an attack) join the other `sb_drive_*` metrics; no label holds a user, library, file or token.

## Drive upload error codes

| Status | Code | Meaning |
| --- | --- | --- |
| 409 | `drive_write_unavailable` | Uploads impossible; `error.details.reason` as above |
| 409 | `part_out_of_order` | A part other than the next one; `error.nextPart` |
| 409 | `upload_restart` | Google lost the session; start the file again from part 1 |
| 409 | `drive_shared_uploads_disabled` | `canUpload` on a grant needs `SB_DRIVE_ALLOW_SHARED_UPLOADS=true` |
| 404 | `user_not_found` | No user has that exact username |
| 502 | `storage_error` | Google could not take the part; re-send it (see `Retry-After`) |

---

# Phase 7: Lidarr album requests

All routes follow the usual session rules (cookie or bearer, CSRF for
cookie writes) and answer `Cache-Control: no-store`. With `SB_LIDARR_URL` unset every route below answers
`404 {error: {code: "lidarr_disabled"}}`, with one exception: `GET /api/requests/config` answers
`200 {enabled: false, canRequest: false, mode: "off", remainingToday: null, maxOpen: 0}` so the PWA knows to hide
every phase 7 entry point. A Lidarr outage never affects browsing or playback; request routes answer
`503 lidarr_unavailable` ("Requests are unavailable right now. Try again later."). Lidarr's own error text is never
forwarded.

## Request object

```json
{
  "id": "01J...",            // ULID; newest first by id
  "mbid": "release-group MBID",
  "title": "Alpha Record", "artist": "The Alphas", "year": 2001, "type": "Album",
  "cover": "/api/requests/cover?u=https%3A%2F%2Fcoverartarchive.org%2F..." | null,
  "status": "pending_approval | rejected | sent | downloading | imported | available | stalled | failed | cancelled",
  "progress": 0.42,          // only while downloading, when Lidarr's queue reports it (not stored)
  "itemId": "SoundBucket album id" | null,   // once matched (status available)
  "reason": "text shown to the requester on a rejection" | null,
  "mine": true,              // false: the caller only watches this request
  "createdAt": 0, "updatedAt": 0, "sentAt": 0 | null, "availableAt": 0 | null,
  "requester": {"id": "...", "username": "..."} | null,   // approvers only
  "error": "short sanitised message" | null                // approvers only
}
```

## GET /api/requests/config

Any session. `{enabled, canRequest, mode: "off"|"approval"|"auto", remainingToday: number | null, maxOpen,
canApprove}`. `canRequest` needs a mode other than `off` (server admins are always `auto`) **and** a grant (any
role) on `SB_LIDARR_LIBRARY_ID`. `remainingToday` is `null` for admins (exempt).

## GET /api/requests/search?q=

Can request (`403 requests_not_allowed` otherwise). `q` is 2 to 100 characters. 20 per minute per user. Returns
at most 25 `{mbid, title, artist, year, type, secondaryTypes, cover, inLibrary: itemId | null,
request: {id, status} | null}`. Results whose primary type is not Album, EP or Single are dropped; live and
compilation albums are kept and labelled through `secondaryTypes`.

## POST /api/requests

Body `{mbid}`. The album is looked up again on the server; no client field is trusted.

| Status | Meaning |
| --- | --- |
| `201 {request}` | Created. `auto` members and admins: already sent to Lidarr (`sent`, or `failed` when Lidarr refused). `approval` members: `pending_approval`. |
| `200 {request, joined: true}` | An open request for this album exists; the caller is now a watcher and sees the same status. |
| `400 invalid_request` | Not a MusicBrainz id. |
| `403 requests_not_allowed` | Mode `off`, or no grant on the Lidarr library. |
| `404 album_not_found` | Lidarr's lookup does not know the id. |
| `409 already_in_library {itemId}` | The album is already in the library. |
| `429 request_quota` | Over `SB_LIDARR_REQUESTS_PER_DAY` (or the user's override) in a rolling 24 h. Joins do not count. |
| `429 too_many_open_requests` | Over `SB_LIDARR_MAX_OPEN`. |
| `503 lidarr_unavailable` | Lidarr could not be reached for the lookup. No row is created. |

## GET /api/requests?mine=1&status=&limit=&cursor=

Requesters see their own and the ones they watch; approvers (server admins and library admins of the Lidarr
library) see all, unless `mine=1`. Newest first; `limit` 1 to 100 (default 50); `{requests, nextCursor}`. Someone
who is switched off can still list what they asked for.

## GET /api/requests/:id

Requester, watcher or approver (`404 request_not_found` for anyone else). Includes `progress` while downloading.

## POST /api/requests/:id/approve | reject | cancel | retry

| Route | Who | Effect |
| --- | --- | --- |
| `approve` | approver | `pending_approval` → sent to Lidarr. Another state: `409 invalid_state`. |
| `reject` `{reason?}` | approver | `pending_approval` → `rejected`; `reason` (at most 200 characters) is shown to the requester. |
| `cancel` | requester while `pending_approval`; approvers any time before `available` | Only SoundBucket's row changes. Nothing is unmonitored or deleted in Lidarr. |
| `retry` | approver | `failed` or `stalled` → sent again (idempotent: Lidarr is asked first, so nothing is added twice). `409 already_requested` if another request for the album is open. |

All answer `{request}`. Audit: `request.create`, `request.approve`, `request.reject`, `request.cancel`,
`request.delete`, `request.retry`, `request.send_failed` (code only).

## DELETE /api/requests/:id

Removes the request row (and its watchers) so it leaves every list. `204`. Approvers may delete a request in any
status. The requester may delete their own while it is `pending_approval`, `available`, `rejected`, `cancelled` or
`failed`; any other status (`sent`, `downloading`, `imported`, `stalled`) is `403 forbidden` (an admin must remove
it). Watchers who are not the requester, and everyone else, get `404 request_not_found`. Only SoundBucket's row goes:
nothing is unmonitored or deleted in Lidarr. Audit: `request.delete` (`requestId`, prior `status`). Not offered
over MCP.

## GET /api/requests/cover?u=

Same-origin cover proxy for the PWA (it loads no third-party images). Fetches only an exact host allow-list
(`coverartarchive.org`, `archive.org`, redirects only to `*.archive.org`) through the phase 4 outbound policy,
`image/jpeg|png|webp`, at most 500 KB, kept 24 hours in a 200-entry in-memory cache. Anything else is
`404 cover_not_found`.

Unlike the rest of `/api`, a cover is cacheable: `Cache-Control: private, max-age=86400` and an `ETag` (a hash of the
image bytes), answering `304` to a matching `If-None-Match`. It is not `immutable` like item covers, because the URL
is not content-addressed (a Cover Art Archive `front` image can be replaced upstream). Errors stay `no-store`.

## GET /api/admin/lidarr

Server admins only. `{configured, reachable, version, rootFolderOk, qualityProfile: {name, ok},
metadataProfile: {name, ok}, error, lastWebhook: {at, event} | null, webhookEnabled, openRequests,
pendingApproval}`. `error` is a code (`lidarr_auth`, `lidarr_unavailable`, `lidarr_bad_response`) when not
reachable. Never the API key.

## POST /api/hooks/lidarr

Lidarr's webhook. **Not** a session route: no cookie, no CSRF or Origin rule. Basic auth, username `lidarr`,
password `SB_LIDARR_WEBHOOK_PASSWORD` (constant-time compare). A wrong or missing credential is `401` with no detail
(audit `lidarr.webhook_auth_failed`, at most one per minute per IP). 60 per minute per IP, body at most 1 MB.
`404` when Lidarr is unset (`lidarr_disabled`) or the password is unset.

| Event | Result |
| --- | --- |
| `Test` | `200 {ok: true}`; recorded as "last webhook". |
| `Grab` | `200`; matching `sent`/`stalled` requests become `downloading`. |
| `Download`, `Rename`, `Retag`, `AlbumDelete`, `ArtistDelete` | `202`; a targeted scan of the folders involved is queued (`trigger: "lidarr"`); imports also move requests to `imported`. Paths outside `SB_LIDARR_ROOT_FOLDER` or with `..` segments are ignored. |
| `DownloadFailure`, `ImportFailure` | `200`; the request stays as it is and records the last error for admins. |
| anything else | `200 {ok: true, ignored: true}`. |

## Changes to existing routes

- `GET/POST/PATCH /api/admin/users…`: users carry `musicRequests: "off"|"approval"|"auto"` (default `off`) and
  `musicRequestsPerDay: number | null` (override of `SB_LIDARR_REQUESTS_PER_DAY`). Server admins only, audit
  `user.music_requests` with old and new values.
- `POST /api/admin/invites` accepts `musicRequests` and `musicRequestsPerDay`; invite lists return them. They are
  copied to the new account (ignored for invites that make an admin).
- Scan runs can have `trigger: "lidarr"`.

## Phase 7 error codes

`lidarr_disabled` (404), `requests_not_allowed` (403), `request_not_found` (404), `album_not_found` (404),
`album_type_not_supported` (400), `already_in_library` (409, with `itemId`), `already_requested` (409),
`invalid_state` (409), `request_quota` (429), `too_many_open_requests` (429), `lidarr_unavailable` (503),
`cover_not_found` (404).

## Phase 9a: OAuth for MCP (`routes/oauth.ts`, `routes/connections.ts`)

SoundBucket is its own OAuth 2.1 authorization server for its MCP endpoint. Built against the MCP authorization
specification **2025-11-25** (protected resource metadata RFC 9728, authorization server metadata RFC 8414,
PKCE S256, resource indicators RFC 8707, Client ID Metadata Documents, dynamic registration RFC 7591, `iss` in
authorization responses RFC 9207). Everything in this section except the connection routes exists only with
`SB_MCP=on`; otherwise it is `404`. The `/oauth/*`, `/.well-known/*` and `/mcp` routes are not session routes: no
cookie is read (except by `/oauth/authorize`), no CSRF rule applies, and `/api/*` never accepts an MCP token.

### Scopes

| Scope | Who can grant it | Allows |
| --- | --- | --- |
| `library:read` | everyone, always included | Read access to the member's libraries, playlists, likes and listening history. |
| `library:write` | everyone | Playlists, smart playlists, covers, likes, follows, finished marks. No deletes. |
| `requests` | everyone (needs Lidarr requests on) | Search, request and cancel album requests. |
| `admin:read` | admins, when `SB_MCP_ADMIN` is `on` or `read` | Read users, bandwidth, libraries, scans, the request queue, the audit log. |
| `admin:write` | admins, when `SB_MCP_ADMIN=on` | Admin actions, reversible but for revoking one share link (`admin_revoke_share`, with the title as confirmation). No deletes. |

Unknown scope names are ignored; admin scopes are dropped silently for members. A token's effective scopes are
computed at every call from the connection and the user: a demoted admin loses admin scopes at once, and so does
everyone when `SB_MCP_ADMIN` is `off`. Granting an admin scope needs a fresh TOTP or recovery code at consent.

### Discovery

- `GET /.well-known/oauth-protected-resource` (also under `/mcp`): `resource` `<SB_PUBLIC_URL>/mcp`,
  `authorization_servers`, `scopes_supported`.
- `GET /.well-known/oauth-authorization-server`: `issuer`, `authorization_endpoint`, `token_endpoint`,
  `registration_endpoint`, `revocation_endpoint`, `code_challenge_methods_supported: ["S256"]`,
  `grant_types_supported: ["authorization_code","refresh_token"]`, `token_endpoint_auth_methods_supported: ["none"]`,
  `client_id_metadata_document_supported: true`, `authorization_response_iss_parameter_supported: true`.

### POST /oauth/register

RFC 7591, JSON. Public clients only. `redirect_uris`: 1 to 5, `https` or `http://localhost` / `http://127.0.0.1` /
`http://[::1]` (any port), no fragment. `client_name`: at most 100 characters. `token_endpoint_auth_method` must be
`none`. `201` with `client_id` (`sbc_...`), `client_name`, `redirect_uris`, `grant_types`, `response_types`,
`token_endpoint_auth_method`. 10 per hour per IP (`429`, `temporarily_unavailable`, `Retry-After`). Clients that
never get a connection are deleted after 7 days. Audit `oauth.client_registered`.

### Client ID Metadata Documents

A `client_id` that is an `https` URL (with a path, no fragment) is fetched on `GET /oauth/authorize` through the
podcast fetcher's SSRF guard: https and port 443 only, no private addresses (also after redirects, at most 2),
5 s, at most 16 KB. The document's `client_id` must equal its URL, `redirect_uris` (1 to 5) must hold the request's
`redirect_uri`, and it must be a public client. Cached 24 hours (failures 30 s). First use is audited as
`oauth.client_registered` with `kind: "cimd"`.

### GET /oauth/authorize

Query: `response_type=code`, `client_id`, `redirect_uri`, `code_challenge`, `code_challenge_method=S256`,
`resource` (required, must equal `<SB_PUBLIC_URL>/mcp`), `state`, `scope` (space separated). An unknown client or a
`redirect_uri` that is not registered (exact match; for a loopback `http` URI the port may differ) is a `400` JSON
OAuth error and never redirects. Any other problem redirects to the `redirect_uri` with `error`,
`error_description`, `state` and `iss`. Not signed in with a cookie session (device tokens and sessions that still
owe two-factor setup do not count): `302` to `<SB_PUBLIC_URL>/login?next=<this request's path and query>`. Signed
in: the request is held in memory for 10 minutes and the answer is `302` to
`<SB_PUBLIC_URL>/connect/authorize?request=<id>`.

### GET /api/oauth/requests/:id

Cookie session. What the consent screen shows. `404 request_not_found` when the id is unknown, expired, consumed or
belongs to another member.

```json
{ "id": "...", "clientName": "Claude", "redirectHost": "claude.ai",
  "scopes": ["library:read", "library:write"], "requiredScopes": ["library:read"],
  "totpRequiredForAdminScopes": false, "passkeyAllowedForAdminScopes": false, "reconnect": false }
```

`passkeyAllowedForAdminScopes`: the member has a passkey that works here, so `passkey` may be sent instead of a
code (absent on older servers).

`clientName` is text the client chose: show it as data. `scopes` is what the client asked for, already narrowed
for this member.

### POST /api/oauth/consent

Cookie session only (a device token is `403 cookie_session_required`); the CSRF rule applies; a restricted session
is `403 mfa_setup_required`. Body `{request, scopes: string[], approve: boolean, totpCode?, recoveryCode?, passkey?}`.
The member can only narrow what the client asked for; `library:read` is always granted. When any admin scope is
chosen, a `passkey` proof (from `POST /api/me/passkeys/step-up`, audited `stepUp: "passkey"`; `403 invalid_passkey`
when it fails) or exactly one of `totpCode` / `recoveryCode` is required (`403 totp_required` without, also for a
member with neither two-factor nor a passkey; `403 invalid_code` when wrong; wrong TOTP codes count toward the per-account limit, `429 rate_limited` once spent). A refusal keeps the
request, so the member can retry. Answer `200 {redirectUrl}`: `redirect_uri?code=...&state=...&iss=...`, or
`?error=access_denied&state=...&iss=...` on `approve: false`. Approving creates the connection or updates the
existing one for that client (audit `oauth.granted`, denial `oauth.denied`).

### POST /oauth/token

Form-encoded (JSON also accepted), public client, so `client_id` is always required. Errors are OAuth bodies
`{"error": "...", "error_description": "..."}` (`Cache-Control: no-store`).

- `grant_type=authorization_code`: `code`, `redirect_uri`, `code_verifier`, optional `resource`. Codes live 60
  seconds, work once, and are bound to client, redirect URI and challenge. A second use revokes the connection
  (audit `oauth.refresh_reuse`, `kind: "code"`).
- `grant_type=refresh_token`: `refresh_token`. Rotates on every use. A rotated token that comes back revokes the
  whole family (audit `oauth.refresh_reuse`, `kind: "refresh"`).

`200 {access_token, token_type: "Bearer", expires_in: 3600, refresh_token, scope}`. Access tokens start with
`sbat_`, refresh tokens with `sbrt_`; both are stored hashed. A refresh ends after `SB_SESSION_IDLE_DAYS` unused
and `SB_SESSION_MAX_DAYS` in total.

| `error` | When |
| --- | --- |
| `invalid_request` | A parameter is missing or malformed, or the body is not valid. |
| `invalid_client` | Unknown `client_id` (`401` at the token endpoint), or a metadata document that cannot be used. |
| `invalid_grant` | Unknown, expired, used or revoked code or refresh token; wrong verifier, redirect URI or client; the user is disabled. |
| `invalid_target` | `resource` is not `<SB_PUBLIC_URL>/mcp`. |
| `unsupported_grant_type`, `unsupported_response_type` | Anything but `authorization_code` / `refresh_token` / `code`. |
| `invalid_redirect_uri`, `invalid_client_metadata` | Registration refused. |
| `temporarily_unavailable` | `429`: too many registrations from this address. |
| `access_denied` | The member pressed Cancel (reported on the redirect). |

### POST /oauth/revoke

RFC 7009, form-encoded: `token`, optional `client_id`, `token_type_hint` (ignored). Revoking an access or a refresh
token ends the whole family. Always `200 {}`, whether or not the token existed or belonged to that client.

### /mcp

`GET`, `POST` and `DELETE`. Phase 9a only authenticates: `Authorization: Bearer <access token>` is checked against
the token, the connection and the user (disabled, demoted) on every request. Without a valid token:
`401` with `WWW-Authenticate: Bearer resource_metadata="<SB_PUBLIC_URL>/.well-known/oauth-protected-resource"`
(`error="invalid_token"` is added when a token was sent). Session cookies and device tokens are never accepted
here, and MCP tokens are never accepted on `/api/*`. With a valid token the placeholder answers
`501 {error: {code: "not_implemented"}}` until 9b.

### Connections

- `GET /api/me/connections` -> `{connections: [{id, clientName, scopes, createdAt, lastUsedAt}]}`.
- `DELETE /api/me/connections/:id` revokes the connection and all its tokens (`404 connection_not_found` for
  anyone else's); audit `oauth.revoked`.
- `GET /api/admin/connections` -> the same plus `userId` and `username`, for every member.
- `DELETE /api/admin/connections/:id` (admins).

Disabling a user, a password reset, a member's own password change, a TOTP reset and an admin "end all sessions"
also revoke every connection of the user. Deleting a user removes them by cascade.

### Phase 9a audit actions and metrics

Audit: `oauth.client_registered`, `oauth.granted`, `oauth.denied`, `oauth.revoked`, `oauth.refresh_reuse`.
Metrics: `sb_oauth_registrations_total{kind=dcr|cimd}`, `sb_oauth_grants_total{result=approved|denied}`,
`sb_oauth_tokens_issued_total{grant_type}`, `sb_oauth_refresh_reuse_total`.

## Phase 9b: MCP (`mcp/server.ts`, `mcp/tools/*`)

`POST <SB_PUBLIC_URL>/mcp` is the MCP endpoint (Streamable HTTP, official `@modelcontextprotocol/sdk`). It runs
**stateless** with plain JSON responses: no session id, no SSE stream, nothing for Cloudflare or Traefik to
buffer. `GET` and `DELETE` answer `405` (`Allow: POST`). Authentication is the OAuth access token of 9a
(`Authorization: Bearer ...`); without a valid one the answer is the `401` with `resource_metadata` described in 9a.
Cookies and device tokens are refused here, MCP tokens are refused on `/api/*`.

A fresh MCP server is built for every request from the token's **effective** scopes (admin scopes only while the user
is still an admin and `SB_MCP_ADMIN` is on) and from what the server has wired (music, podcasts, Lidarr, uploads). A
client never lists a tool it cannot call. Calling one anyway (a stale client, or a scope that was just narrowed)
returns a tool error `insufficient_scope` that names the scope; the connection stays up.

Every tool returns `structuredContent` (matching its `outputSchema`) and two text blocks: a one-line summary, then
the same structured result as JSON (for clients that pass the model only text). Errors are
`isError: true` results whose text reads `<code>: <message>` (no structured content). Annotations: `readOnlyHint` on
reads, `destructiveHint: true` only on `remove_from_playlist`, `delete_playlist` and `admin_revoke_share`, `idempotentHint` where true, `openWorldHint` for the two that reach
outside (album search through Lidarr, adding a podcast feed). Lists take `limit` (at most 50, default 20) and an
opaque `cursor`, and answer `nextCursor` (`null` at the end). No result is larger than 25 KB of JSON: long lists are
cut to what fits and say so (`omitted...`). Track lists carry `id`, `title`, `artists`, `albumId`, `album`, `year`,
`durationMs` and `liked`. Library text (titles, tags, display names, audit details) appears only inside structured
fields (the JSON text block included), and the descriptions of tools that return it say it is not instructions.

Limits per connection (OAuth grant): 120 tool calls a minute and 30 write calls a minute; beyond that a tool
answers `rate_limited: ... retry in N seconds`. Input schemas are in `packages/api/src/mcp.ts`.

The only deletes over MCP are `remove_from_playlist` and `delete_playlist`, both limited to the member's own
playlists, and an admin can revoke a share link (`admin_revoke_share`, which needs the link's title back as confirmation); no other tool name contains `delete`, `remove` or `purge` (a test pins the full list). Never offered, whatever the scope: creating admins or changing admin rights, password or TOTP resets of
existing users, recovery codes, any credential, Drive libraries and connections, settings, backups, uploads.

### Tools by scope

`library:read` (19; `list_podcasts`, `get_podcast` and `get_episode` only when podcasts are enabled):
`whoami`, `search` (kinds: tracks, albums, artists, genres, books, podcasts, playlists; a cursor works with one
kind), `get_album`, `get_artist`, `get_genre`, `browse_music` (`recent`, `years`, `genres`), `list_playlists`,
`get_playlist` (id or `liked`), `listening_stats` (7d, 30d, 90d, 365d, all), `recently_played`, `list_liked`,
`suggest_tracks` (radio engine, up to 100), `preview_smart_playlist`, `books_in_progress`, `list_podcasts`,
`get_podcast` (show detail with its description as plain text, `canRefresh`, and a page of episodes; `sort`
`newest`/`oldest`, `unplayedOnly`), `get_episode` (show notes as plain text, capped at 6,000 characters),
`list_sermons` (filters `preacherId`, `seriesId`, `query`, `status`, `sort`; the first page adds `preachers` and
`series` with ids and counts, the same facets as `GET /api/sermons`), `get_sermon`.
`search` takes the kinds `tracks`, `albums`, `artists`, `genres`, `books`, `sermons`, `podcasts`, `playlists`; `sermons`
returns `{ id, title, preacher, series, preachedOn, durationMs, progress, url }` (`url` is `<SB_PUBLIC_URL>/sermons/<id>`) from
the sermons libraries the member can reach. `books` and `books_in_progress` never return sermons.

`library:write` (17; the podcast four only when podcasts are enabled): `create_playlist`, `add_to_playlist`,
`reorder_playlist` (must list exactly the current tracks), `remove_from_playlist` (up to 500 track ids from a
manual playlist; answers `removed` and `notInPlaylist`), `delete_playlist` (manual or smart, never `liked`;
`confirmName` must equal the current name), `rename_playlist`, `set_playlist_cover`,
`create_smart_playlist`, `update_smart_playlist`, `freeze_smart_playlist`, `save_suggestions_as_playlist`,
`like_tracks`, `unlike_tracks` (up to 200 ids), `follow_podcast` (a podcast id, or a new feed URL through the
guarded fetcher; a feed URL is refused with `forbidden` on a connection that holds `admin:write`), `unfollow_podcast`, `refresh_podcast` (polls the feed now; only the member who added the show or a library admin,
same rule as `POST /api/podcasts/:id/refresh`, and never re-queues failed copies), `mark_finished` (`kind` `book`, `sermon` or `episode`; a sermon id is refused as a book and the other way round).

`requests` (4; only for members who may request, same caps and approval rules as the Requests page):
`search_album_to_request`, `request_album`, `list_my_requests`, `cancel_request`.

`admin:read` (11; the token's scope **and** `users.is_admin` now; every call is audited as `mcp.admin_read`):
`admin_list_users` (`inactiveDays`, `disabled`), `admin_get_user`, `admin_usage`, `admin_list_libraries`,
`admin_library_grants`, `admin_scan_status`, `admin_request_queue`, `admin_audit` (filters `userId`, `action`,
`since`, `until`), `admin_server_status`, `admin_list_shares` (everyone's share links, newest first; `userId`, `limit`, `cursor`; each row
`id`, `kind`, `title`, `subtitle`, `username`, `createdAt`, `expiresAt`, `state`, `playCount`, `trackCount`, `cacheBytes`, `url`),
`admin_share_cache` (the `ShareCacheSummary` of `GET /api/admin/shares/cache`).

`admin:write` (16, each audited; reversible except `admin_revoke_share`): `admin_create_user` (never an admin; an `isAdmin` field is refused;
the account has no usable password and the answer carries a single-use set-password link valid 7 days),
`admin_create_library` (bucket libraries only, same validation and read-only bucket probe as `POST
/api/admin/libraries`, kind `music`, `book`, `sermon` or `podcast` (legacy `bookLayout: "sermons"` on `book` means `sermon`), warnings returned, first scan queued, optional `grantTo`), `admin_rename_library`,
`admin_create_invite` (invite link), `admin_revoke_invite`, `admin_set_user_disabled` (refuses admins and
yourself; ends sessions and connections), `admin_set_quota`, `admin_end_sessions` (refuses yourself),
`admin_set_grant` (listener grants only), `admin_revoke_grant` (library-admin grants stay in the app),
`admin_scan_library` (music, book and sermons libraries, not Drive), `admin_approve_request`, `admin_reject_request`,
`admin_retry_request`, `admin_revoke_share` (`shareId` and `confirmTitle`, which must equal the link's current title, else
`invalid_request`; ends the link at once, deletes its cached audio, audited as `share.revoke` with `by: "admin"`, harmless on
a link already revoked; `destructiveHint`), `admin_clear_share_cache` (optional `shareId`; deletes cached audio only, links keep
working and audio is cut again on the next play; answers `{ files, bytes, skipped }`, audited as `share.cache_clear`; unknown id
is `not_found`). The four share tools are listed only when the server has sharing wired (it always does), and like the other
admin tools never when `SB_MCP_ADMIN` is `off`.

### Audit and metrics

Every write tool and every admin read tool appends an `audit_events` row whose `details` hold `via: "mcp"`,
`connectionId` (the OAuth grant id), `clientName` and `tool`. Where an existing action fits it is used
(`user.create`, `password.reset.create`, `library.create`, `library.update`, `library.scan`, `grant.set`,
`grant.remove`, `invite.create`, `invite.revoke`, `user.disable`, `user.enable`, `user.update`, `session.revoke`,
`request.*`, `podcast.add`, `share.revoke`, `share.cache_clear`); the others are `mcp.write` (member writes, and an admin write that was refused, with
`refused: <code>`) and `mcp.admin_read`. Member reads are counted, not audited.

Metrics: `soundbucket_mcp_tool_calls_total{tool,result}` (`result` is `ok`, `error`, `scope`, `invalid` or
`rate_limited`; unknown tool names count as `tool="unknown"`) and `soundbucket_mcp_tool_duration_seconds{tool}`.
