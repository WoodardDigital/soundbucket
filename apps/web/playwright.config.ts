import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  timeout: 90_000,
  retries: 0,
  reporter: "list",
  use: {
    baseURL: process.env.SB_E2E_URL ?? "http://localhost:8080",
    viewport: { width: 390, height: 844 },
    // The local test bed (testbed/) serves TLS from its own internal CA.
    ignoreHTTPSErrors: !!process.env.SB_E2E_TESTBED,
    launchOptions: {
      // Use a system Chromium when Playwright's own download is unavailable.
      executablePath: process.env.PW_CHROMIUM || undefined,
      args: [
        "--autoplay-policy=no-user-gesture-required",
        // The presigned stream URL names the compose host "minio"; MinIO is published on localhost.
        "--host-resolver-rules=MAP minio 127.0.0.1",
        // Test bed: trust its CA by key hash, so the service worker registers too.
        ...(process.env.SB_E2E_SPKI
          ? [`--ignore-certificate-errors-spki-list=${process.env.SB_E2E_SPKI}`]
          : []),
      ],
    },
  },
});
