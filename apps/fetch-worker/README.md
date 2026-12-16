# SoundBucket fetch worker

A small, outbound-only program that lets a SoundBucket server on an address YouTube blocks (a data
centre, a cluster) still keep YouTube channels and playlists as podcasts. It runs on a machine whose
home IP YouTube does not block: it polls the server over HTTPS, runs `yt-dlp` locally, and uploads the
audio back to the server in chunks. It never opens a port, and it has no bucket keys, no database
access and no way to see anything but the one job it has claimed.

Using it is an explicit admin choice: YouTube sources are off until an admin turns them on and
acknowledges YouTube's terms, and the backend `ytdlp_remote` must be selected in the admin page.

## 1. Create a worker token (admin)

In the admin page, YouTube, Workers: create a worker (a label such as `home-box`). The token
(`sbw_...`) is shown once. The server keeps only its SHA-256, so it cannot show it again; rotate the
worker to get a new one. A token works only on `/api/worker/v1/*`. Revoke it in the same page at any
time; it stops working at once.

## 2. Run it (rootless Podman)

```bash
podman build -f apps/fetch-worker/Containerfile -t soundbucket-fetch-worker .

podman secret create sbf_token ./token.txt          # then delete token.txt
# optional: a throwaway Google account's cookies, Netscape cookies.txt format
podman secret create sbf_cookies ./cookies.txt

podman run -d --name soundbucket-fetch-worker --restart=always \
  --userns=keep-id --read-only --cap-drop=all --security-opt no-new-privileges \
  --tmpfs /tmp:rw,size=4g -v sbf-state:/state \
  --secret sbf_token,target=/run/secrets/sbf_token \
  --secret sbf_cookies,target=/run/secrets/sbf_cookies \
  -e SBF_SERVER_URL=https://soundbucket.example.com \
  -e SBF_COOKIES_FILE=/run/secrets/sbf_cookies \
  localhost/soundbucket-fetch-worker:latest
```

Leave out the `sbf_cookies` lines if you do not use cookies. For a boot-time user service, put the same
options in a Quadlet unit (`~/.config/containers/systemd/soundbucket-fetch-worker.container`, with
`Secret=sbf_token` and `Environment=SBF_SERVER_URL=...`) and run `loginctl enable-linger`.

Without a container (Node 24, `yt-dlp` and `ffmpeg` on the PATH):

```bash
npm ci && npm run build -w @soundbucket/fetch-worker
SBF_SERVER_URL=https://soundbucket.example.com SBF_TOKEN_FILE=./token.txt SBF_STATE_DIR=./state \
  SBF_YTDLP_PATH=yt-dlp SBF_YTDLP_UPDATE=off node apps/fetch-worker/dist/index.js
```

## Configuration

| Variable                            | Default                  | Meaning                                                                                                                                                                                                                |
| ----------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SBF_SERVER_URL`                    | none, required           | `https://soundbucket.example.com`. `https` only; `http` is accepted for a loopback address (testing).                                                                                                                  |
| `SBF_TOKEN_FILE`                    | `/run/secrets/sbf_token` | File holding the worker token (a Podman secret).                                                                                                                                                                       |
| `SBF_COOKIES_FILE`                  | none                     | Optional Netscape cookies file. Copied into each job's private directory for the run and deleted with it; the server never sends cookies.                                                                              |
| `SBF_STATE_DIR`                     | `/state`                 | Scratch space for jobs and the updatable yt-dlp.                                                                                                                                                                       |
| `SBF_YTDLP_PATH`                    | `yt-dlp`                 | The binary that runs.                                                                                                                                                                                                  |
| `SBF_YTDLP_BAKED_PATH`              | none                     | If set and `SBF_YTDLP_PATH` is missing, the pinned binary is copied there first.                                                                                                                                       |
| `SBF_YTDLP_UPDATE`                  | `off`                    | `off`, `startup` or `daily`: opt in to running `yt-dlp -U`. Off by default so the image-pinned binary is used. `-U` trusts the release host and checks only a checksum published with the same release (no signature). |
| (server side) `SB_WORKER_ALLOW_IPS` | empty                    | Set on the SoundBucket server, not here: restrict `/api/worker/*` to these IPs or CIDRs (the address this worker's traffic arrives from). A worker outside the list gets `403`.                                        |
| `SBF_LIMIT_RATE_KBPS`               | `0`                      | yt-dlp download rate cap (0 = off).                                                                                                                                                                                    |
| `SBF_JS_RUNTIME`                    | `node`                   | The JavaScript runtime handed to yt-dlp.                                                                                                                                                                               |

The token and the cookies are never logged: log lines carry only short codes and counts, and anything
shaped like a worker token is scrubbed from them. yt-dlp is started without a shell and with a rebuilt
environment, so the token never reaches it.

## Protocol (for reference)

All calls are `Authorization: Bearer <token>` plus `X-SB-Worker-Version: 1`, to `/api/worker/v1/`:
`hello`, `jobs/claim` (long poll; `204` with `Retry-After` when idle, blocked or capped),
`jobs/:id/heartbeat`, `jobs/:id/upload` (`GET` for where the server stands, `PUT ?offset=N` for one
chunk), `jobs/:id/complete`, `jobs/:id/fail`. A `409 lease_lost` or `409 cancelled` means abandon the
job. The worker takes `audio` jobs (one at a time) and `list` jobs (resolve a handle, list a channel or
playlist) on separate lanes, so a long download never blocks a member waiting on a lookup.

## Development

```bash
npm run typecheck -w @soundbucket/fetch-worker
npm test -w @soundbucket/fetch-worker      # fake server and fake yt-dlp; nothing touches YouTube
```
