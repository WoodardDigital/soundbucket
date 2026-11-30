import type { IncomingMessage, ServerResponse } from "node:http";

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

export function sendBuffer(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: Buffer | string,
  contentType: string,
  headers: Record<string, string> = {},
): void {
  const buf = typeof body === "string" ? Buffer.from(body) : body;
  res.writeHead(status, { "content-type": contentType, "content-length": buf.length, ...headers });
  res.end(req.method === "HEAD" ? undefined : buf);
}

export const notFound = (res: ServerResponse, what = "not_found"): void =>
  sendJson(res, 404, { error: what });

export async function readBody(req: IncomingMessage, max = 5 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readJson(req: IncomingMessage): Promise<unknown> {
  const raw = await readBody(req);
  if (!raw.trim()) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export type RangeResult =
  | { kind: "full" }
  | { kind: "partial"; start: number; end: number }
  | { kind: "invalid" };

/** One `bytes=` range against a body of `size` bytes. Several ranges are answered with the whole body. */
export function parseRange(header: string | undefined, size: number): RangeResult {
  if (!header) return { kind: "full" };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m)
    return header.trim().startsWith("bytes=") && header.includes(",")
      ? { kind: "full" }
      : { kind: "invalid" };
  const [, a, b] = m;
  if (a === "" && b === "") return { kind: "invalid" };
  let start: number;
  let end: number;
  if (a === "") {
    const n = Number(b);
    if (n === 0) return { kind: "invalid" };
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (start >= size || start > end) return { kind: "invalid" };
  return { kind: "partial", start, end };
}

/** Body with Range, HEAD and Accept-Ranges support. */
export function serveRanged(
  req: IncomingMessage,
  res: ServerResponse,
  body: Buffer,
  contentType: string,
  extra: Record<string, string> = {},
): void {
  const size = body.length;
  const base = { "content-type": contentType, "accept-ranges": "bytes", ...extra };
  const r = parseRange(req.headers.range, size);
  if (r.kind === "invalid") {
    res.writeHead(416, { ...base, "content-range": `bytes */${size}`, "content-length": 0 });
    res.end();
    return;
  }
  if (r.kind === "partial") {
    const part = body.subarray(r.start, r.end + 1);
    res.writeHead(206, {
      ...base,
      "content-range": `bytes ${r.start}-${r.end}/${size}`,
      "content-length": part.length,
    });
    res.end(req.method === "HEAD" ? undefined : part);
    return;
  }
  res.writeHead(200, { ...base, "content-length": size });
  res.end(req.method === "HEAD" ? undefined : body);
}
