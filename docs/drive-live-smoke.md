# Google Drive live smoke checklist

**Manual, never run in CI.** Run it with **your own Google account** before announcing Drive libraries.
CI and the test suite use a fake Drive server only; no automated test talks to a real Google endpoint. Written,
not claimed done: tick each box only when you have done it, and correct `OPERATIONS.md` where
Google's pages or behaviour differ (the facts to verify are listed at the end of OPERATIONS.md, "Google Drive").

Prerequisites: a deployment with a public `https` `SB_PUBLIC_URL` (a real domain, not a bare IP; a `*.ts.net` name is
probably not accepted by Google as a redirect or authorised domain, verify), `SB_DRIVE_ENABLED=true`, a user with
*can connect Google Drive*, and a Drive folder with about 20 audio files in a few sub-folders (a small audiobook plus
an album). Use a throwaway Google account if you can.

For each mode that is enabled (A own client, B service account, C server app):

- [ ] Connect. The connect screen/API shows the redirect URI, the account address that was attached, and (A) a
      scope matching "read" or "read and upload". Mode A: the app is published **In production** (Testing mode expires
      the refresh token after 7 days).
- [ ] Create a library on the folder. The first scan finds all files; items browse; covers appear.
- [ ] Play a track and an audiobook chapter; **seek** forwards and backwards; stop and resume. A second device plays
      the same chapter (check the cache hit in `sb_drive_cache_blocks_total{result="hit"}`).
- [ ] Add a file with the Drive website; rescan (or wait `SB_DRIVE_POLL_SECONDS`) and confirm it shows up
      (mode C with `drive.file`: confirm it does **not**, and that uploads through SoundBucket do).
- [ ] Upload a small book (several parts, a part boundary at a chunk size) with write scope. Check that
      `.soundbucket-incoming/` is empty afterwards, the files sit in `Author/Title/`, nothing was copied twice, and
      the Drive bin received only the empty staging folder. Delete the upload from SoundBucket and confirm the files
      are in the **Drive bin**, not gone.
- [ ] Mode B only: a personal folder is read-only (`service_account_needs_shared_drive`); a Shared Drive folder takes
      uploads.
- [ ] Revoke access in Google Account → Security → Third-party access. Within a poll/play the library shows
      **Needs reconnect**; Reconnect restores everything with the same account.
- [ ] Disconnect in SoundBucket: Google shows the app gone; libraries stay "Disconnected"; nothing in Drive changed.
- [ ] Share a library with a second user by exact username; they can play it and cannot see the account address.
      Revoke the share and confirm access ends at once.
- [ ] Grep the server logs and `/metrics` for your refresh token, access token, client secret and any
      `upload_id=` value: none may appear.
- [ ] Note the actual Google behaviour for each item under "Verify before announcing" and update the docs. Record
      whether the unverified-app 100-user cap and the verification requirements match what the docs claim.
