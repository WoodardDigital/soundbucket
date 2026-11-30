import type { Config } from "./config.ts";

export type WebhookResult = { skipped: true } | { status: number } | { error: string };

/** POST a Lidarr-shaped webhook to SoundBucket with Basic auth `lidarr:<password>`. */
export async function postWebhook(cfg: Config, payload: unknown): Promise<WebhookResult> {
  if (!cfg.sbUrl || !cfg.webhookPassword) return { skipped: true };
  try {
    const res = await fetch(`${cfg.sbUrl}/api/hooks/lidarr`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`lidarr:${cfg.webhookPassword}`).toString("base64")}`,
        "user-agent": "Lidarr/2.9.6.4552 (fake)",
      },
      body: JSON.stringify(payload),
    });
    await res.arrayBuffer().catch(() => undefined);
    return { status: res.status };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
