# kind drill checklist (phase 0 + phase 1)

A one-off end-to-end drill of `deploy/k8s` on a throwaway [kind](https://kind.sigs.k8s.io/) cluster under
rootless Podman, before a real cluster. Tick each box and note anything that differs.

Ground rules: use a **separate kubeconfig** for the drill (`export KUBECONFIG=$(mktemp)` before
`kind create cluster`), never the real one. Use in-cluster MinIO, never the real bucket or `.env`.
Delete the cluster at the end.

## 0. Cluster and image

- [ ] `export KIND_EXPERIMENTAL_PROVIDER=podman KUBECONFIG=$(mktemp)`
- [ ] `kind create cluster --name sb-drill` (rootless Podman needs cgroup v2 delegation; see the
  kind "rootless" docs if it fails)
- [ ] Build: `docker --context podman build --load -t soundbucket:latest .`
- [ ] Load: `podman save docker.io/library/soundbucket:latest -o /tmp/sb.tar && kind load image-archive /tmp/sb.tar --name sb-drill`.
  The manifest says `soundbucket:latest` with `IfNotPresent`, which resolves to
  `docker.io/library/soundbucket:latest`. If Podman saved it as `localhost/soundbucket`,
  retag first or the pod sits in `ErrImagePull`.
- [ ] `kubectl get storageclass`: kind's default `standard` (local-path, RWO) is fine for the drill.

## 1. In-cluster MinIO (drill only)

- [ ] Run a single MinIO Deployment + Service in namespace `soundbucket` (image
  `docker.io/chainguard/minio:latest`, root user/password `minioadmin`), then create the buckets
  `soundbucket-media` and `soundbucket-backups` (e.g. a one-shot `chainguard/minio-client` Job
  with `MC_HOST_local=http://minioadmin:minioadmin@minio:9000` and `mb`).
- [ ] Put one object under `books/` in `soundbucket-media` (e.g. `kubectl port-forward svc/minio 9000`
  and any S3 client).

## 2. Config

- [ ] Copy `deploy/k8s/secret.example.yaml` to a temp file (not into the repo), set
  `SB_S3_ACCESS_KEY_ID`/`SB_S3_SECRET_ACCESS_KEY` to `minioadmin` and `SB_SECRET_KEY` to a
  fresh `openssl rand -base64 48`. Note the key: step 7 needs it.
- [ ] Confirm `SB_SECRET_KEY` is only in the Secret: `kubectl kustomize deploy/k8s | grep SB_SECRET_KEY` prints nothing.
- [ ] Patch the ConfigMap for the drill (kustomize overlay in a temp dir, or `kubectl edit` after
  apply): `SB_S3_ENDPOINT=http://minio:9000`, `SB_S3_FORCE_PATH_STYLE=true`,
  `SB_PUBLIC_URL=http://localhost:8080` (so cookies are not `Secure` over the port-forward).
- [ ] `kubectl apply -f deploy/k8s/namespace.yaml -f <secret>` then `kubectl apply -k <overlay>`.

## 3. Phase 0 behaviour

- [ ] Pod becomes Ready; `startupProbe` passes; no restarts (`kubectl get pod -w`).
- [ ] Pod runs as uid 1000 with a read-only root filesystem; `/data` is writable (fsGroup) and
  holds `soundbucket.db` and `soundbucket.lock`.
- [ ] `kubectl port-forward svc/soundbucket 8080`: `/healthz` 200, `/readyz` 200 with
  `Cache-Control: no-store`, `/metrics` has `sb_` series (and needs the bearer token if set).
- [ ] Scale MinIO to 0: `/readyz` stays 200 but reports the bucket as degraded; the pod is not
  restarted and stays Ready. Scale MinIO back.
- [ ] `kubectl exec deploy/soundbucket -- node dist/index.js backup create` then `backup list`.
- [ ] `kubectl rollout restart deploy/soundbucket`: the old pod terminates (log `shutting down`,
  exit 0) **before** the new one starts (strategy `Recreate`, never two pods).

## 4. Phase 1 first run

- [ ] `kubectl logs deploy/soundbucket | grep FIRST-RUN` shows the setup token (once per start).
- [ ] `kubectl exec deploy/soundbucket -- node dist/index.js setup-token` prints a new token and
  the old one stops working.
- [ ] `POST /api/setup {token, username, password}` → 201, `mfaSetupRequired: true`, cookie
  `sb_session` HttpOnly SameSite=Lax (no `Secure` over http).
- [ ] With that session: `GET /api/admin/users` → 403 `mfa_setup_required`; `GET /api/me` → 200.
- [ ] Enrol: `POST /api/me/totp/begin` (send `Origin: http://localhost:8080`; without it → 403
  `csrf_rejected`), compute the code (e.g. `npx tsx -e` with `apps/server/src/auth/totp.ts`
  `totpAt(secret, Date.now())`), `POST /api/me/totp/confirm` → 10 recovery codes. Admin routes now 200.
- [ ] `curl --path-as-is http://localhost:8080/%61pi/admin/users` → 401 (encoded path cannot skip auth).
- [ ] `OPTIONS /api/admin/users` with an `Origin` → no `Access-Control-*` headers.

## 5. Libraries, invites, users

- [ ] Create library `books/` → 201, no warnings; `empty/` → 201 with a warning; `books/sub` → 409.
- [ ] Invite with a `listener` grant on Books → URL `http://localhost:8080/invite/<code>`;
  `GET /api/invites/<code>` shows only `{valid, expiresAt}`; accept → 201; accept again → 410.
- [ ] New user logs in (`client: "device"` → token in body, no cookie); `GET /api/libraries` lists only Books.
- [ ] CLI through `kubectl exec`: `user list`; `user reset-password <u>` prints a `/reset/` link that
  works once and ends the user's sessions; `user reset-totp <admin>` ends the admin's sessions and
  the next login is restricted until re-enrolment;
  `printf '%s\n' "$PW" | kubectl exec -i deploy/soundbucket -- node dist/index.js user create frank --password-stdin`;
  `user disable <last admin>` is refused; `setup-token` now fails ("setup is already complete").
- [ ] `kubectl exec -it ... user create alice` prompts twice without echo (needs `-it`).

## 6. Client IP behind a proxy (if an ingress or cloudflared is part of the drill)

- [ ] Without `SB_TRUSTED_PROXIES`, a request with a forged `CF-Connecting-IP` logs the peer
  address, not the header value.
- [ ] With `SB_TRUSTED_PROXIES` = pod CIDR (kind default `10.244.0.0/16`) and
  `SB_CLIENT_IP_HEADER=cf-connecting-ip`, the request log `ip` is the header value; 10 bad logins
  for one user from one header IP → 429 with `Retry-After`; another header IP is unaffected.

## 7. Lose the volume, restore with the same key

- [ ] `backup create`; note the user list.
- [ ] `kubectl scale deploy/soundbucket --replicas=0`, `kubectl delete pvc soundbucket-data`,
  re-apply (fresh PVC), with `SB_AUTO_RESTORE=true` (the default in the ConfigMap).
- [ ] Logs show `auto-restore: database restored`; no FIRST-RUN token.
- [ ] Admin logs in with password + current TOTP; a recovery code works once; the invited user
  still exists and still sees only Books.
- [ ] Optional: repeat with a **different** `SB_SECRET_KEY`: the pod starts, password login gives a
  challenge, the TOTP step fails with `invalid_code` and the log has
  `TOTP secret cannot be decrypted — SB_SECRET_KEY differs ...`; `user reset-totp` is the way out.

## 8. Cleanup

- [ ] `kind delete cluster --name sb-drill`; remove the temp kubeconfig, secret file and image tar.
- [ ] `podman ps -a` shows nothing from the drill.
