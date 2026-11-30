import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakes, type Fakes } from "../src/app.ts";
import { type Config, loadConfig } from "../src/config.ts";

export interface Running {
  fakes: Fakes;
  base: string;
  config: Config;
  stop(): Promise<void>;
}

/** Start the fakes on a random port; the public base follows the port. */
export async function startFakes(env: Record<string, string> = {}): Promise<Running> {
  const config = loadConfig({
    FAKES_LOG: "silent",
    FAKES_STATE_DIR: mkdtempSync(join(tmpdir(), "sbfakes-test-state-")),
    ...env,
  });
  const fakes = await createFakes(config);
  const port = await fakes.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;
  config.publicBase = base;
  return { fakes, base, config, stop: () => fakes.close() };
}

export const KEY = loadConfig({}).lidarrApiKey;
export const withKey = { "x-api-key": KEY };

export async function getJson<T = any>(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(url, { headers });
  return { status: res.status, body: (await res.json()) as T };
}

export async function post<T = any>(
  url: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    method: "POST",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as T };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
