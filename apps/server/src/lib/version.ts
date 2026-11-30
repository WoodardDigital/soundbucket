import { readFileSync } from "node:fs";

function readPackageVersion(): string {
  try {
    const url = new URL("../../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(url, "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** App version; `SB_VERSION` overrides the package.json value (e.g. git sha in CI images). */
export function getVersion(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SB_VERSION?.trim();
  return override ? override : readPackageVersion();
}
