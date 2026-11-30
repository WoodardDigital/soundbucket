# Test-bed fakes: one HTTP server impersonating Lidarr, MusicBrainz, CAA, Audnexus, iTunes, RSS feeds and Google (OAuth + Drive).
# Build from the repo root:  podman build -f testbed/fakes/Dockerfile -t sb-fakes .
FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY testbed/fakes/package.json testbed/fakes/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY testbed/fakes/src ./src
COPY testbed/fakes/catalog.json ./catalog.json
# Source files keep the build host's modes; make them readable by the unprivileged user.
RUN chmod -R a+rX /app \
 && mkdir -p /state && chown node:node /state

ENV NODE_ENV=production \
    FAKES_PORT=9100 \
    FAKES_STATE_DIR=/state
EXPOSE 9100
USER node
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.FAKES_PORT||9100)+'/__health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/main.ts"]
