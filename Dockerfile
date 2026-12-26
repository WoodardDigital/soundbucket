# syntax=docker/dockerfile:1
# Base image pinned by digest (the tag is for reading). Bump both together when taking a new Node 24 image.
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS build
WORKDIR /app
# Toolchain only needed if better-sqlite3 has no prebuilt binary for the platform.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/fetch-worker/package.json apps/fetch-worker/
COPY packages/api/package.json packages/api/
RUN npm ci
COPY packages/api packages/api
COPY apps/server apps/server
# Files keep their host modes, so a checkout made under umask 077 would be unreadable to the runtime
# `node` user: normalise to world-readable here, before anything is copied into the runtime stage.
RUN chmod -R a+rX /app
RUN npm run build -w @soundbucket/api && npm run build -w @soundbucket/server

# PWA (phase 2b): static SvelteKit build, served by the server from /app/web.
FROM build AS web-build
COPY apps/web apps/web
RUN chmod -R a+rX apps/web
RUN npm run build -w @soundbucket/web

FROM build AS prod-deps
RUN npm ci --omit=dev -w @soundbucket/server

# yt-dlp for YouTube sources (off unless an admin enables it). The standalone release binary (bundles
# its own Python, so none is installed), pinned with its published SHA-256 and checked here. It is only
# the fallback: the server keeps an updatable copy on the /data volume (/data/tools/yt-dlp) because
# the root filesystem is read-only, seeding it from this one. Bump version and both hashes together;
# the hashes are the release's SHA2-256SUMS entries for yt-dlp_linux and yt-dlp_linux_aarch64.
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS ytdlp
ARG TARGETARCH
ARG YTDLP_VERSION=2026.12.06
ARG YTDLP_SHA256_AMD64=babeaad74de6d6457ea026b3934fff8de57e0d65a353d93895957af07c427046
ARG YTDLP_SHA256_ARM64=08f4e51c5b8ed97db1a9ee4b0a30d4865472223f8ebb8684dc343f726e2cac31
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && case "${TARGETARCH:-amd64}" in \
      amd64) asset=yt-dlp_linux; sum="$YTDLP_SHA256_AMD64" ;; \
      arm64) asset=yt-dlp_linux_aarch64; sum="$YTDLP_SHA256_ARM64" ;; \
      *) echo "unsupported arch ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
 && mkdir -p /opt/yt-dlp \
 && curl -fsSL -o /opt/yt-dlp/yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/${asset}" \
 && echo "${sum}  /opt/yt-dlp/yt-dlp" | sha256sum -c - \
 && chmod 0755 /opt/yt-dlp/yt-dlp

FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data \
 && chown node:node /data
# The PWA is static read-only files, so the read-only root filesystem keeps working.
ENV NODE_ENV=production \
    SB_DATA_DIR=/data \
    SB_WEB_DIR=/app/web
WORKDIR /app/apps/server
# The image's own Node doubles as the JavaScript runtime yt-dlp needs for YouTube (--js-runtimes node).
COPY --from=ytdlp /opt/yt-dlp/yt-dlp /opt/yt-dlp/yt-dlp
COPY --from=prod-deps /app/node_modules /app/node_modules
COPY --from=build /app/packages/api/package.json /app/packages/api/package.json
COPY --from=build /app/packages/api/dist /app/packages/api/dist
COPY --from=build /app/apps/server/dist ./dist
# The migrator reads only the journal and the SQL files, so the JSON snapshots stay out of the image.
COPY --from=build /app/apps/server/drizzle/*.sql ./drizzle/
COPY --from=build /app/apps/server/drizzle/meta/_journal.json ./drizzle/meta/_journal.json
COPY --from=build /app/apps/server/package.json ./package.json
COPY --from=web-build /app/apps/web/build /app/web
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.SB_PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["tini", "--", "node", "dist/index.js"]
CMD ["serve"]
