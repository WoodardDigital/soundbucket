# Deploying SoundBucket to Kubernetes

Plain manifests in `deploy/k8s/`, written for a cluster behind Cloudflare (the steps work without it).

Scope: phase 0 (server foundations: config, S3, SQLite, backups, health checks, metrics) and
phase 1 (auth: first-run setup, users, TOTP, sessions), plus the cluster needs of later phases
(sections 11 and 13, Google Drive). Library scanning and music settings are in `docs/OPERATIONS.md`.

## Why SoundBucket runs as a singleton

The database is SQLite, which has exactly one writer. The server must run as one pod, with one
copy of the data, at all times. The manifests enforce this in four ways:

- `replicas: 1` in `deploy/k8s/deployment.yaml`. Do not scale it.
- `strategy: Recreate`. Kubernetes stops the old pod before it starts the new one. A rolling
  update would start a second pod on the same database.
- A `ReadWriteOnce` PVC (`deploy/k8s/pvc.yaml`). Only one node can mount it. Use a block storage
  class (Longhorn RWO, Ceph RBD, a cloud provider's block-storage CSI). Never use NFS, CephFS or any RWX class.
  SQLite locking is unreliable on network filesystems and can corrupt the database.
- An OS file lock at `/data/soundbucket.lock`, held for the server's whole life. A second
  `serve` on the same data directory refuses to start. This is a last line of defence, not a
  substitute for the first three.

The pod also uses `terminationGracePeriodSeconds: 45`. On SIGTERM the server finishes
within one deadline, `SB_SHUTDOWN_DEADLINE_MS` (default 25 s): it waits for a running backup, scan or upload
commit inside that time, cuts what is still open, then closes the database and exits. The deadline must stay
below the grace period (45 s here; Compose's stop timeout is 30 s), or the kubelet sends SIGKILL mid-shutdown.

## What is in `deploy/k8s/`

| File | What it does |
| --- | --- |
| `namespace.yaml` | Creates the `soundbucket` namespace. |
| `configmap.yaml` | Non-secret settings. You must edit the public URL and the S3 settings. |
| `secret.example.yaml` | Template for the Secret. Copy it, fill it in, apply it yourself. |
| `pvc.yaml` | 5 Gi `ReadWriteOnce` claim for `/data`. |
| `deployment.yaml` | The single pod: probes, security context, resources, volumes. |
| `service.yaml` | `ClusterIP` service on port 8080. |
| `kustomization.yaml` | Lists everything above except the Secret and `optional/`. |
| `optional/servicemonitor.yaml` | Prometheus scrape config. Needs the Prometheus operator. |
| `optional/cloudflared.example.yaml` | Cloudflare Tunnel connector. Example only. |

The Secret is not in `kustomization.yaml` on purpose: it holds real credentials and never goes
into Git. `deploy/k8s/secret.yaml` is already in `.gitignore`.

## 1. Build and pin the image

The Deployment points at `soundbucket:latest`. Build your own image, push it to your registry,
and pin a tag.

```bash
docker build -t registry.example.com/soundbucket:0.1.0 .
docker push registry.example.com/soundbucket:0.1.0
```

Then uncomment the `images:` block in `deploy/k8s/kustomization.yaml` and set your name and tag:

```yaml
images:
  - name: soundbucket
    newName: registry.example.com/soundbucket
    newTag: "0.1.0"
```

Do not run production on `latest`. Podman users can run `podman build` with the same arguments.

## 2. Create the Secret

Three required values and one optional:

| Key | Required | Notes |
| --- | --- | --- |
| `SB_S3_ACCESS_KEY_ID` | yes | Access key for the media and backup buckets. |
| `SB_S3_SECRET_ACCESS_KEY` | yes | Secret key for the same credentials. |
| `SB_SECRET_KEY` | yes | At least 32 characters. Encrypts TOTP secrets. See below. |
| `SB_METRICS_TOKEN` | no | If set, `/metrics` requires `Authorization: Bearer <token>`. |

### Generate SB_SECRET_KEY

```bash
openssl rand -base64 48
```

This prints 64 random characters. Put the output in `SB_SECRET_KEY`. Keep a copy somewhere safe,
outside the cluster. The key is needed to read TOTP secrets:

- Restoring a backup with the same key keeps two-factor login working.
- Losing the key forces every user to enrol TOTP again.
- A restore with a different key starts, but TOTP checks fail. The log says so. Each affected
  user then needs `user reset-totp` (see the first-run section).

### Create the Secret

```bash
cp deploy/k8s/secret.example.yaml deploy/k8s/secret.yaml
# edit deploy/k8s/secret.yaml and replace every REPLACE_ME value
kubectl apply -f deploy/k8s/namespace.yaml
kubectl apply -f deploy/k8s/secret.yaml -n soundbucket
```

The namespace must exist before the Secret. `secret.yaml` stays on your machine. Check that the
key is not in the rendered manifests:

```bash
kubectl kustomize deploy/k8s | grep SB_SECRET_KEY    # prints nothing
```

If the Secret is missing when the pod starts, the pod stays in `CreateContainerConfigError`.

## 3. Edit the ConfigMap

In `deploy/k8s/configmap.yaml`, change:

| Key | Default in the file | What to set |
| --- | --- | --- |
| `SB_PUBLIC_URL` | `https://soundbucket.example.com` | The public https address of the server. Required: the server refuses to start without it. Links and cookies use it. |
| `SB_S3_ENDPOINT` | `https://s3.us-east-1.example.com` | Your S3 endpoint. |
| `SB_S3_REGION` | `us-east-1` | Region for that endpoint. |
| `SB_S3_BUCKET` | `soundbucket-media` | Your media bucket. |
| `SB_BACKUP_S3_BUCKET` | `soundbucket-backups` | A separate bucket for backups (recommended). |
| `SB_BACKUP_S3_ENDPOINT` | not set | Only if backups go to another endpoint. Set the two backup keys in the Secret too. |

The rest of the file has safe defaults:

- `SB_DATA_DIR=/data`, `SB_PORT=8080`, `SB_LOG_LEVEL=info`.
- `SB_REQUIRE_TOTP=admins`: admin accounts must use two-factor login. Other values are `none`
  and `all`.
- `SB_SESSION_IDLE_DAYS=30`, `SB_SESSION_MAX_DAYS=90`, `SB_INVITE_DEFAULT_HOURS=72`,
  `SB_AUDIT_RETENTION_DAYS=180`.
- `SB_COOKIE_SECURE` is not set. It defaults to `true` because `SB_PUBLIC_URL` starts with `https:`.
- `SB_S3_FORCE_PATH_STYLE=false`, `SB_S3_READ_ONLY=false`.
- `SB_BACKUP_TARGET=s3`, `SB_AUTO_RESTORE=true`.

**Read-only media key, separate backup key.** Keep `SB_S3_READ_ONLY=true` for the media bucket and give
backups their own bucket and key. Put `SB_BACKUP_S3_BUCKET`, `SB_BACKUP_S3_ENDPOINT`,
`SB_BACKUP_S3_PREFIX` and `SB_BACKUP_S3_FORCE_PATH_STYLE` in the ConfigMap, and
`SB_BACKUP_S3_ACCESS_KEY_ID` and `SB_BACKUP_S3_SECRET_ACCESS_KEY` in the Secret (see
`deploy/k8s/secret.example.yaml`). The two keys go together, and an endpoint needs them. The read-only flag
does not apply to the backup client, which can only write under the backup prefix.

The proxy settings are commented out. Turn them on behind Cloudflare (see the Cloudflare section).

If the backup bucket is the media bucket, the server falls back to local backups on the PVC and
logs a warning.

## 4. Apply the manifests

```bash
kubectl apply -k deploy/k8s
kubectl -n soundbucket rollout status deploy/soundbucket
kubectl -n soundbucket get pods,pvc
```

The first rollout can take up to five minutes (the startup probe budget). The pod should show
`1/1 Running` and the PVC `Bound`. If the pod does not start, read the logs first:

```bash
kubectl -n soundbucket logs deploy/soundbucket
kubectl -n soundbucket describe pod -l app.kubernetes.io/name=soundbucket
```

A failed config check stops the server at once. The log names each bad setting.

## 5. Probes and readiness

The Deployment has three probes:

| Probe | Path | When | Failure effect |
| --- | --- | --- | --- |
| `startupProbe` | `/healthz` | every 10 s, up to 30 times (300 s) | Restarts the pod if it never passes. |
| `livenessProbe` | `/healthz` | every 20 s, 3 failures | Restarts the pod. |
| `readinessProbe` | `/readyz` | every 15 s, 3 failures | Removes the pod from the Service. |

The startup budget is large on purpose: auto-restore and database migrations run before the port
opens.

`/healthz` only says the process is up and never checks a dependency, so a bucket outage cannot
cause a restart loop.

`/readyz` runs four checks. Only two can make the server unready:

| Check | Required | What it tests | Failure result |
| --- | --- | --- | --- |
| `db` | yes | Writes can take the database lock. | 503 (unavailable). |
| `ffprobe` | yes | `ffprobe -version` worked at startup. | 503 (unavailable). |
| `storage` | no | `HeadBucket` on the media bucket, cached 30 s, 5 s timeout. | `degraded`, still 200. |
| `backups` | no | Newest backup age, and the last verify result. | `degraded`, still 200. |

`backups` reports `degraded` when the newest backup is older than twice `SB_BACKUP_MAX_AGE_HOURS`
(48 h with the default of 24). It also reports `degraded` when the last weekly verify failed. On a
new install with no backups yet, it reports `degraded` until the first backup runs.

Storage is not required because, with one replica, a failing readiness probe removes the only pod
from the Service (a full outage). Users can still log in and sync progress while the bucket is down.

Check readiness by hand:

```bash
kubectl -n soundbucket port-forward svc/soundbucket 8080:8080
curl -s http://localhost:8080/readyz
```

The body looks like `{"status":"ok"|"degraded"|"unavailable","checks":{...}}`. Each check has
`ok`, `required` and `detail`.

## 6. First run: setup token and first admin

With no users in the database, the server creates a one-time setup token on every start until
setup is done, and logs it once at `warn` level.

### Read the token from the logs

```bash
kubectl -n soundbucket logs deploy/soundbucket | grep FIRST-RUN
```

The token is a live credential until setup is done. Treat the log as sensitive; do not ship it
to a log service other people can read.

### Get a new token without restarting

If the line is gone, or you want a fresh token:

```bash
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js setup-token
```

Any earlier token stops working, including the one in the log. The command fails once any user
exists.

### Create the first admin

Send the token with the first admin's name and password. Use the public URL as the `Origin`:

```bash
curl -i https://soundbucket.example.com/api/setup \
  -H 'Content-Type: application/json' \
  -H 'Origin: https://soundbucket.example.com' \
  -d '{"token":"<TOKEN>","username":"admin","password":"<A LONG PASSWORD>"}'
```

A success returns `201`, sets the session cookie (`__Host-sb_session`), and reports `mfaSetupRequired: true`. The
endpoint returns `409` once any user exists.

Until the admin enrols two-factor login, admin routes return `403 mfa_setup_required`. Enrol with
`POST /api/me/totp/begin`, then confirm the code with `POST /api/me/totp/confirm`. Confirm returns
ten recovery codes. Each code works once. Store them somewhere safe, outside the cluster.

### Add other users

Users are created with the CLI, which works while the server runs.

```bash
# prompts for the password twice, so run it with -it
kubectl -n soundbucket exec -it deploy/soundbucket -- node dist/index.js user create alice

# non-interactive: read the password from stdin
printf '%s\n' "$PW" | kubectl -n soundbucket exec -i deploy/soundbucket -- \
  node dist/index.js user create frank --password-stdin

# other user commands
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js user list
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js user reset-password alice
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js user reset-totp alice
```

Add `--admin` to `user create` to make an administrator. `user reset-password` prints a one-time
reset link. `user reset-totp` ends that user's sessions and forces a new two-factor enrolment.

## 7. Backups

### What is backed up

A snapshot of the SQLite database, taken with SQLite's online backup, checked, compressed with zstd and
uploaded to the backup bucket as `soundbucket-<YYYY-MM-DDTHH-mm-ss-SSSZ>.sqlite.zst` under the
prefix `_system/backups/`. Media files are not copied: the media bucket is the source of truth.

### Schedule and retention

Defaults (no need to set them):

| Setting | Default | Meaning |
| --- | --- | --- |
| `SB_BACKUP_CRON` | `0 3,15 * * *` | Backup every 12 hours. |
| `SB_BACKUP_VERIFY_CRON` | `30 4 * * 0` | Download and check the newest backup every Sunday. |
| `SB_BACKUP_KEEP_RECENT` | `14` | Keep the newest 14 backups. |
| `SB_BACKUP_KEEP_WEEKLY` | `8` | Keep the newest backup from each of the last 8 weeks. |
| `SB_BACKUP_KEEP_MONTHLY` | `6` | Keep the newest backup from each of the last 6 months. |
| `SB_BACKUP_MAX_AGE_HOURS` | `24` | On start, run a backup if the newest one is older than this. `0` turns it off. |

The server also takes a backup before every migration that has pending changes. See Upgrades.

### Run backups by hand

```bash
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js backup create
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js backup list
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js backup verify       # newest
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js backup verify <name>
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js backup prune
```

`backup prune` deletes backups that fall outside the retention rules above.

The metrics `sb_backup_last_success_timestamp_seconds`, `sb_backup_last_verify_ok` and
`sb_backup_last_verify_timestamp_seconds` show backup health. Alert on them if you run Prometheus.

### Recovery point

Anything written after the newest backup is lost: up to 12 hours with the default schedule.

### Restore into a fresh PVC (the normal recovery path)

Use this when you lose the node or the PVC. The ConfigMap sets `SB_AUTO_RESTORE=true`, so the
server restores itself:

1. Keep the same `SB_SECRET_KEY` and the same bucket settings.
2. Stop the pod and delete the old claim. The claim cannot be deleted while the pod uses it.

   ```bash
   kubectl -n soundbucket scale deploy/soundbucket --replicas=0
   kubectl -n soundbucket delete pvc soundbucket-data
   ```

3. Apply the manifests again. This creates a new, empty PVC and starts the pod.

   ```bash
   kubectl apply -k deploy/k8s
   kubectl -n soundbucket logs deploy/soundbucket | grep -E 'auto-restore|FIRST-RUN'
   ```

If the data directory has no database and backups exist, the server restores the newest backup
that passes verification. It logs `auto-restore: database restored`. It then runs migrations and
starts. If a backup fails verification, the server tries the next older one.

If there are no backups at all, the server starts fresh and logs a new setup token (see the
first-run steps).

After a restore, log in with a password and a current TOTP code, or a recovery code (each works once).

### Restore a specific backup by hand

Use this to roll back to an older backup on an existing PVC. `restore` refuses to run while the
server holds the lock, so stop the server first.

```bash
kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js backup list   # find the name
kubectl -n soundbucket scale deploy/soundbucket --replicas=0
```

Save this as a Job manifest, with the name from `backup list` and the Deployment's image:

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: soundbucket-restore
spec:
  backoffLimit: 0
  template:
    spec:
      restartPolicy: Never
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
      containers:
        - name: restore
          image: registry.example.com/soundbucket:0.1.0   # same image as the Deployment
          args: ["restore", "--name", "soundbucket-<timestamp>.sqlite.zst", "--force"]
          envFrom:
            - configMapRef:
                name: soundbucket-config
            - secretRef:
                name: soundbucket-secrets
          volumeMounts:
            - name: data
              mountPath: /data
      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: soundbucket-data
```

Then run it and bring the server back:

```bash
kubectl -n soundbucket apply -f restore-job.yaml
kubectl -n soundbucket logs job/soundbucket-restore -f
kubectl -n soundbucket delete job soundbucket-restore
kubectl -n soundbucket scale deploy/soundbucket --replicas=1
```

Omit `--name` to restore the newest valid backup. Omit `--force` if the data directory has no
database. With `--force`, the current database is moved aside, not deleted: the files stay on the
PVC as `soundbucket.db.pre-restore-<timestamp>*`. Check the PVC free space afterwards.

Test restores in a throwaway cluster before you need one. `docs/KIND-DRILL.md` has a step for this.

## 8. Upgrades

Upgrades cause a short outage. The old pod stops before the new pod starts.

1. Build and push the new image with a new tag. Do not reuse a tag.
2. Change `newTag` in `deploy/k8s/kustomization.yaml`.
3. Apply and wait for the rollout.

   ```bash
   kubectl apply -k deploy/k8s
   kubectl -n soundbucket rollout status deploy/soundbucket
   ```

If the new pod finds pending migrations, before serving traffic it:

- writes a local snapshot to `/data/backups/pre-migrate-<timestamp>.sqlite` on the PVC;
- if the backup target is S3, also takes a normal backup with the reason `pre-migration`;
- runs the migrations.

Going back to an older image does not undo migrations. Restore the backup taken just before the
upgrade (find it with `backup list`, then follow "Restore a specific backup by hand").
This matters most for migration 0032 (sermons become their own library kind): an image from before it
cannot read the converted libraries, so going back past it needs the pre-upgrade snapshot. Details:
[OPERATIONS.md](OPERATIONS.md#rollback-manual).

## 9. Metrics (optional ServiceMonitor)

The server serves Prometheus metrics at `/metrics` on the `http` port. Every series has the `sb_`
prefix, plus the default Node metrics. Examples are `sb_auth_logins_total`,
`sb_auth_rate_limited_total`, `sb_backup_last_verify_ok` and `sb_db_size_bytes`.

If you run the Prometheus operator, apply the ServiceMonitor:

```bash
kubectl apply -n soundbucket -f deploy/k8s/optional/servicemonitor.yaml
```

Edit its `metadata.labels` first: Prometheus only scrapes monitors that match its selector (for
example `release: kube-prometheus-stack`).

To require a token on `/metrics`:

1. Set `SB_METRICS_TOKEN` in `soundbucket-secrets` (see the Secret section).
2. Create a Secret with the same value for Prometheus:

   ```bash
   kubectl -n soundbucket create secret generic soundbucket-metrics-token --from-literal=token=<TOKEN>
   ```

3. Uncomment the `authorization` block in `servicemonitor.yaml`, then apply it again.

## 10. Cloudflare

Use a Tunnel (below) or a proxied hostname. Either way, note these limits and settings.

### Limits that Cloudflare enforces

- Request bodies over 100 MB fail at Cloudflare, not in SoundBucket. The limit is for the Free
  and Pro plans.
- If the origin does not start a response in about 100 s, Cloudflare returns `524`. Keep requests
  short. Never wait on a slow job inside one request.

### Client IP and trusted proxies

Behind Cloudflare the server sees the proxy as the direct peer, so every request looks like it
comes from the proxy and login rate limiting treats all users as one client. Set both in the
ConfigMap:

```yaml
SB_TRUSTED_PROXIES: "10.42.0.0/16"        # the address range of your proxy pods (example)
SB_CLIENT_IP_HEADER: cf-connecting-ip   # cloudflared tunnel; behind Traefik use x-forwarded-for (below)
```

- `SB_CLIENT_IP_HEADER` names the header that holds the real client IP.
- The server reads that header only when the direct peer is inside `SB_TRUSTED_PROXIES`.
  Requests from anywhere else get the peer address, so a forged header does nothing.
- If the header is set without trusted proxies, the server logs a warning and ignores the header.

**Behind Cloudflare and Traefik, use `x-forwarded-for`, not `cf-connecting-ip`.** Traefik passes
`cf-connecting-ip` through untouched, so a caller who bypasses Cloudflare can forge it. Traefik does
rewrite `X-Forwarded-For`, so it reaches the pod as either `<peer>` (one entry) or
`<..., client, cloudflare-edge>` (two or more). With `SB_CLIENT_IP_HEADER: x-forwarded-for` the server
applies this rule, and only when the direct peer is in `SB_TRUSTED_PROXIES`:

- two or more entries: take the second-to-last;
- one entry: take that entry;
- entries are trimmed and empty ones are ignored;
- if the chosen entry is not a valid IP, use the peer address.

```yaml
SB_TRUSTED_PROXIES: "10.42.0.0/16"   # the Traefik pods (example)
SB_CLIENT_IP_HEADER: x-forwarded-for
```

Narrow `SB_TRUSTED_PROXIES` to the proxy pods when you can; a whole pod network is broader than
needed. Find the pod addresses with:

```bash
kubectl -n soundbucket get pods -l app.kubernetes.io/name=cloudflared -o wide
```

Set `SB_PUBLIC_URL` to the public https hostname. Cookies are marked `Secure` because of it.

### Option A: Cloudflare Tunnel (cloudflared)

`deploy/k8s/optional/cloudflared.example.yaml` runs two stateless connector pods. The tunnel has
no inbound ports.

1. In Cloudflare Zero Trust, create a tunnel and copy its token.
2. Create the token Secret:

   ```bash
   kubectl -n soundbucket create secret generic cloudflared-token --from-literal=token=<TUNNEL_TOKEN>
   ```

3. Pin the cloudflared image version in the example file. It uses `latest` as shipped.
4. Apply the connector:

   ```bash
   kubectl apply -n soundbucket -f deploy/k8s/optional/cloudflared.example.yaml
   ```

5. In the tunnel's public hostname, point the service at
   `http://soundbucket.soundbucket.svc.cluster.local:8080`.
6. Set `SB_TRUSTED_PROXIES` and `SB_CLIENT_IP_HEADER` as shown above. Then apply the ConfigMap
   and restart the pod.

Warning: the tunnel forwards every path to the server, including `/metrics`. Set
`SB_METRICS_TOKEN`, or block `/metrics` with a Cloudflare rule. Otherwise anyone can read the
metrics from the internet.

### Option B: proxied hostname with an ingress

The manifests do not include an Ingress. If you add one, the direct peer is your ingress
controller, not Cloudflare. Set `SB_TRUSTED_PROXIES` to the address range of that controller.
Set `SB_CLIENT_IP_HEADER` as above.

## 11. Podcasts (phase 4a)

Podcast libraries make the pod contact the internet on its own: it polls feeds, fetches covers, and (for the
proxy, `preserve` mode and audio extraction) downloads episodes. Settings are the `SB_PODCAST_*` ConfigMap keys
listed in `docs/OPERATIONS.md`; the defaults need no change. What the cluster must allow:

- **Outbound 80 and 443.** The pod must reach arbitrary public hosts on TCP 80 and 443, plus DNS. The server refuses
  every other port. If the namespace has a default-deny egress `NetworkPolicy`, add a rule for them, for example:

  ```yaml
  apiVersion: networking.k8s.io/v1
  kind: NetworkPolicy
  metadata:
    name: soundbucket-podcast-egress
    namespace: soundbucket
  spec:
    podSelector:
      matchLabels:
        app.kubernetes.io/name: soundbucket
    policyTypes: [Egress]
    egress:
      - ports:                     # DNS
          - { protocol: UDP, port: 53 }
          - { protocol: TCP, port: 53 }
      - ports:                     # feeds and episodes
          - { protocol: TCP, port: 80 }
          - { protocol: TCP, port: 443 }
  ```

  Allow your S3 endpoint as well if your policy is strict. The server already refuses private, link-local and
  metadata addresses itself, so you may leave the destination open, or narrow it with `ipBlock` and `except` as
  defence in depth. With egress blocked, adding a show fails with `feed_unreachable`, and `sb_podcast_polls_total{outcome="error"}`
  rises. `SB_PODCASTS_ENABLED=false` makes no outbound request.
- **Polling is single-instance because the pod is.** The poller keeps its schedule and queue in SQLite and runs in the
  one pod, with no leader election. Never run a second replica (see "Why SoundBucket runs as a singleton"): two pollers
  would fetch every feed twice and write the same database.
- **Space on the data volume.** The temporary files of a preserve download and an audio extraction live in
  `/data/tmp/podcasts`, and the audio cache in `/data/podcast-cache`. Both are on the PVC, not in the `/tmp` emptyDir. A
  download can be up to `SB_PODCAST_MAX_EPISODE_MB` (default 1 GiB), the server wants that plus 1 GiB of headroom free
  before it starts one, and the cache can hold `SB_PODCAST_CACHE_MB` (default 2 GiB). The default 5 Gi claim is enough only
  for light use: if you preserve or use video episodes, enlarge `pvc.yaml` (and the storage class must allow expansion),
  or lower those two settings. Leftover temporary files are removed at startup, and the cache can be deleted at any time.
- **Snippet sharing** keeps its clips in `/data/shares` (about 1 MB per minute of clip, rebuilt on demand, not backed up) and
  downloads a stream-only episode into `/data/tmp/shares` while it cuts a clip, which needs the same egress as podcasts. Set
  `SB_SHARES_ENABLED: "false"` to turn it off. The public pages are `/s/*`: route them to the same service as the app.
- **In-cluster hosts are unreachable on purpose.** The address policy refuses the cluster's own ranges (pod, service and
  node networks, `*.svc.cluster.local`, `*.internal`, and CGNAT space such as Tailscale). A feed served from another
  service in the cluster works only if its host is listed in `SB_PODCAST_ALLOW_HOSTS`. That is the only way, and it is a
  security decision: it also lets managers point feeds at those hosts. Set it in the ConfigMap, for example
  `SB_PODCAST_ALLOW_HOSTS: "feeds.media.svc.cluster.local:8080"`. The startup log prints a warning naming the list.
- **Preserve needs a writable key.** `SB_S3_READ_ONLY=false` and an access key that can write the media bucket.
- **Cloudflare.** The proxy and presigned-URL paths follow the same rules as downloads. Proxy playback streams from the
  first byte and is not hit by the 100 second limit. Direct play and presigned URLs do not go through Cloudflare at all.

## 12. Local test with kind

Before deploying to a real cluster, run the manifest set on a throwaway kind cluster: see
`docs/KIND-DRILL.md`. It uses an in-cluster MinIO and never touches your real kubeconfig, bucket
or `.env`.

## 13. Uploads (phase 5a)

Uploads stream through the pod, so the ingress must allow one chunk as a request body and should not buffer it:

```yaml
metadata:
  annotations:
    nginx.ingress.kubernetes.io/proxy-body-size: 100m
    nginx.ingress.kubernetes.io/proxy-request-buffering: "off"
    nginx.ingress.kubernetes.io/proxy-read-timeout: "300"
```

ConfigMap keys: `SB_UPLOADS_ENABLED`, `SB_UPLOAD_CHUNK_BYTES` (keep it at or below 95 MiB; Cloudflare's body
limit is 100 MB), `SB_UPLOAD_MAX_FILE_BYTES`, `SB_UPLOAD_SESSION_TTL_HOURS`, and `SB_USER_LIBRARY_PREFIX` to let
users create libraries (see `deploy/k8s/configmap.yaml`). The bucket key needs write permissions on the library
and staging prefixes (see `docs/OPERATIONS.md`), so `SB_S3_READ_ONLY` must be `"false"` for uploads. Part bodies
are streamed straight to S3 (no spooling), so the `/tmp` `emptyDir` needs no extra sizing for uploads.

## Google Drive libraries (phase 6)

Off by default (`SB_DRIVE_ENABLED: "false"`); nothing changes on upgrade. To turn it on:

- **ConfigMap** (`deploy/k8s/configmap.yaml`, commented examples): `SB_DRIVE_ENABLED`, `SB_DRIVE_MODES`,
  `SB_DRIVE_APP_SCOPE`, `SB_DRIVE_BROAD_SCOPE_ACK`, `SB_DRIVE_MAX_LIBRARIES_PER_USER`, `SB_DRIVE_READ_ONLY`,
  `SB_DRIVE_ALLOW_SHARED_UPLOADS`, `SB_DRIVE_CACHE_BYTES`, `SB_DRIVE_POLL_SECONDS`, `SB_DRIVE_FULL_SCAN_CRON`,
  `SB_DRIVE_MAX_FILES`, and the playback limits (`SB_DRIVE_MAX_STREAMS_*`, `SB_DRIVE_RPS_PER_CREDENTIAL`). Every
  variable, its default and its meaning is in `docs/OPERATIONS.md` ("Settings"). `SB_PUBLIC_URL` must be the
  public `https` origin, because Google rejects other redirect URIs; register
  `<SB_PUBLIC_URL>/api/drive/oauth/callback` in Google Cloud.
- **Secret** (`secret.example.yaml`): only for mode C, `SB_DRIVE_CLIENT_ID` and `SB_DRIVE_CLIENT_SECRET` (the
  deployment's own app; set both or neither). Users' own client secrets, key files and refresh tokens are never in
  the manifests: they are sealed in the SQLite database under a key derived from `SB_SECRET_KEY`, so **keep that Secret
  stable** (changing it disconnects every Drive credential). Back up the data volume and `SB_SECRET_KEY` together.
- **Cache volume.** The block cache lives under `SB_DATA_DIR/cache/drive/` on the data PVC. Size
  `SB_DRIVE_CACHE_BYTES` (default 2 GiB, `0` turns it off) below the free space of the volume and include it in the
  PVC request; it is disposable (rebuilt on demand, purged on disconnect).
- **Loopback probe port.** `ffprobe`/`ffmpeg` read Drive files through an HTTP listener bound to `127.0.0.1` on an
  ephemeral port **inside the pod**. Do not add it to the Service, the Ingress or a NetworkPolicy allow-list; it is
  never reachable from outside the container.
- **Egress.** The pod needs outbound `https` (443) to `oauth2.googleapis.com` and `www.googleapis.com` only (and
  `*.googleusercontent.com` if Google redirects media downloads, verify). The server enforces this allow-list itself;
  a NetworkPolicy may mirror it. `accounts.google.com` is only opened by the user's browser.
- **Timeouts and body size.** Playback streams are long-lived responses: raise the ingress `proxy-read-timeout`
  (the server cuts a stalled Google read after 60 s). Uploads into Drive use the same chunk size and
  `proxy-body-size` as Phase 5 (parts go in order, one per file).
- **Single replica.** Token caches, the block-cache index, the probe proxy and upload mutexes are in memory; keep
  `replicas: 1` with `Recreate`.

## Lidarr (phase 7)

Off by default (no `SB_LIDARR_URL`). Lidarr runs on another host; the cluster reaches it over a private network (the example below uses **Tailscale**) and
Lidarr reaches SoundBucket's webhook over the normal public HTTPS URL. Do the Lidarr-side steps from `SETUP.md`
("Connecting Lidarr") first.

- **ConfigMap** (`deploy/k8s/configmap.yaml`, commented example):

  ```yaml
  SB_LIDARR_URL: "http://lidarr-ts.soundbucket.svc.cluster.local:8686"   # the egress Service below
  SB_LIDARR_LIBRARY_ID: "<music library id>"
  SB_LIDARR_ROOT_FOLDER: "/music"
  SB_LIDARR_LIBRARY_SUBFOLDER: "Lidarr"   # /music is the library's Lidarr/ folder
  SB_LIDARR_QUALITY_PROFILE: "Any"        # optional
  SB_LIDARR_METADATA_PROFILE: "Standard"  # optional
  ```

  The optional limits (`SB_LIDARR_TIMEOUT_MS`, `SB_LIDARR_POLL_SECONDS`, `SB_LIDARR_REQUESTS_PER_DAY`,
  `SB_LIDARR_MAX_OPEN`, `SB_LIDARR_STALE_DAYS`) are in `docs/OPERATIONS.md`.
- **Secret** (`secret.example.yaml`, applied by a person like the others): `SB_LIDARR_API_KEY` and
  `SB_LIDARR_WEBHOOK_PASSWORD` (at least 24 characters). Never put them in the ConfigMap or the manifests.
- **Tailscale egress** (example; **verify the operator's current chart and annotation names** before applying). Install
  the Tailscale Kubernetes operator (Helm, its own `tailscale` namespace, an OAuth client Secret you apply), tag it
  and allow `tag:k8s-soundbucket` to reach the Lidarr host on TCP 8686 only in your tailnet ACL. Then an egress
  Service in the `soundbucket` namespace:

  ```yaml
  apiVersion: v1
  kind: Service
  metadata:
    name: lidarr-ts
    namespace: soundbucket
    annotations:
      tailscale.com/tailnet-fqdn: lidarr-host.your-tailnet.ts.net
      tailscale.com/proxy-class: soundbucket-egress     # optional: a ProxyClass that sets the tag
  spec:
    type: ExternalName
    externalName: placeholder          # the operator rewrites this
    ports:
      - port: 8686
        protocol: TCP
  ```

  SoundBucket's origin is then `http://lidarr-ts.soundbucket.svc.cluster.local:8686`.
- **NetworkPolicy.** The `app-egress` policy must allow TCP 8686 to pods in the `tailscale` namespace (the egress
  proxy) and nothing else in `10.0.0.0/8` or `100.64.0.0/10`. SoundBucket's Lidarr client deliberately does not use
  the podcast SSRF guard (it would block those ranges): the fixed `SB_LIDARR_URL` origin, no redirects and the
  NetworkPolicy are the controls.
- **Webhook.** Lidarr calls `https://<SB_PUBLIC_URL host>/api/hooks/lidarr` with basic auth. If a Cloudflare rule or
  WAF sits in front, allow that path (it carries no cookie).
- **Alert** (PrometheusRule example): `sb_lidarr_up == 0` for 30 minutes, severity warning. The series does not
  exist while Lidarr is unset, and it appears after the first poll or status check.
- **Check.** `kubectl -n soundbucket exec deploy/soundbucket -- node dist/index.js lidarr test`.
- Single replica, as ever: the poller and the in-memory request state assume one instance.
