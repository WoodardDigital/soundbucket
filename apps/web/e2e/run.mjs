// Playwright smoke test driver: starts MinIO + the soundbucket:dev image with docker-compose.dev.yml
// (rootless Podman: run with DOCKER_CONTEXT=podman), uploads a generated fixture book to the LOCAL
// MinIO bucket, runs the smoke test, then tears everything down. Never touches a real bucket.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const project = "sbe2e";
const compose = [
  "compose",
  "-p",
  project,
  "-f",
  join(root, "docker-compose.dev.yml"),
  "-f",
  join(root, "docker-compose.e2e.yml"),
];
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { stdio: "inherit", ...opts });
const out = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8" }).stdout.trim();

const require = createRequire(join(root, "apps/server/package.json"));
const { S3Client, PutObjectCommand } = require("@aws-sdk/client-s3");

let code = 1;
try {
  sh("docker", [...compose, "down", "-v"]);
  if (sh("docker", [...compose, "up", "-d"]).status !== 0) throw new Error("compose up failed");
  const base = "http://localhost:8080";
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  const dir = mkdtempSync(join(tmpdir(), "sbe2e-"));
  const mp3 = join(dir, "01.mp3");
  const ff = sh("ffmpeg", [
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=90",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "32k",
    mp3,
  ]);
  if (ff.status !== 0) throw new Error("ffmpeg is needed to build the fixture");
  const s3 = new S3Client({
    endpoint: "http://localhost:9000",
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: "minioadmin", secretAccessKey: "minioadmin" },
  });
  await s3.send(
    new PutObjectCommand({
      Bucket: "soundbucket-media",
      Key: "Audiobooks/Jane Austen/Pride and Prejudice/01.mp3",
      Body: readFileSync(mp3),
      ContentType: "audio/mpeg",
    }),
  );
  const token = out("docker", [
    "exec",
    `${project}-soundbucket-1`,
    "node",
    "dist/index.js",
    "setup-token",
  ])
    .split(/\s+/)
    .pop();
  const r = sh("npx", ["playwright", "test"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, SB_E2E_URL: base, SB_E2E_SETUP_TOKEN: token },
  });
  code = r.status ?? 1;
} finally {
  sh("docker", [...compose, "down", "-v"]);
}
process.exit(code);
