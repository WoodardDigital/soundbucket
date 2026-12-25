import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AuthServices } from "../../src/auth/services.js";
import type { AuthEnv } from "./auth-env.js";
import { PUBLIC_URL } from "./http-env.js";
import { type LidarrEnv, makeLidarrEnv } from "./lidarr-env.js";
import { seedAlbum } from "./music-seed-http.js";

export const REDIRECT = "https://claude.example/callback";
export const RESOURCE = `${PUBLIC_URL}/mcp`;

export interface McpResult {
  isError: boolean;
  text: string;
  // biome-ignore lint/suspicious/noExplicitAny: tests inspect structured results loosely
  data: any;
}

/**
 * Token minting and a real MCP SDK client over Streamable HTTP for any test server built with
 * `{ mcp: {} }`. Listens on a loopback port.
 */
export async function makeMcpKit(e: {
  app: {
    listen(o: { port: number; host: string }): Promise<unknown>;
    server: { address(): unknown };
  };
  svc: AuthServices;
  opened: AuthEnv["opened"];
}) {
  await e.app.listen({ port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${(e.app.server.address() as AddressInfo).port}`;
  const clients: Client[] = [];

  /** Mint an access token through the 9a OAuth service (what the browser flow ends in). */
  function token(userId: string, scopes: string[]): { access: string; grantId: string } {
    const { oauth } = e.svc;
    const client = oauth.registerClient({ name: "Test Claude", redirectUris: [REDIRECT] });
    const grant = oauth.grant(userId, client.id, scopes as never);
    const verifier = randomBytes(32).toString("base64url");
    const code = oauth.issueCode({
      grantId: grant.id,
      redirectUri: REDIRECT,
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
      resource: RESOURCE,
      scopes: scopes as never,
    });
    const { tokens } = oauth.exchangeCode({
      code,
      clientId: client.id,
      redirectUri: REDIRECT,
      verifier,
      resource: RESOURCE,
    });
    return { access: tokens.accessToken, grantId: grant.id };
  }

  /** A real SDK client, connected over Streamable HTTP with a bearer token. */
  async function connect(access: string): Promise<Client> {
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${access}` } },
      }),
    );
    await client.listTools();
    clients.push(client);
    return client;
  }

  async function call(
    c: Client,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<McpResult> {
    const r = await c.callTool({ name, arguments: args });
    const first = (r.content as { type: string; text?: string }[])[0];
    const text = first?.text ?? "";
    if (r.isError === true) {
      // Errors read "<code>: <message>" and carry no structured content.
      const m = /^([a-z_]+): ([\s\S]*)$/.exec(text);
      return { isError: true, text, data: { error: { code: m?.[1], message: m?.[2] } } };
    }
    return { isError: false, text, data: r.structuredContent ?? {} };
  }

  const tools = async (c: Client) => (await c.listTools()).tools.map((t) => t.name).sort();

  return {
    base,
    token,
    connect,
    call,
    tools,
    /** Connect as `userId` with `scopes` in one go. */
    async as(userId: string, scopes: string[]) {
      const t = token(userId, scopes);
      return { ...t, client: await connect(t.access) };
    },
    audit(action?: string) {
      const rows = e.opened.sqlite
        .prepare(
          "SELECT action, actor_user_id, target_user_id, details_json FROM audit_events ORDER BY id",
        )
        .all() as {
        action: string;
        actor_user_id: string | null;
        target_user_id: string | null;
        details_json: string | null;
      }[];
      return rows
        .filter((r) => !action || r.action === action)
        .map((r) => ({
          action: r.action,
          actor: r.actor_user_id,
          target: r.target_user_id,
          details: r.details_json ? (JSON.parse(r.details_json) as Record<string, unknown>) : null,
        }));
    },
    async closeClients() {
      await Promise.allSettled(clients.map((c) => c.close()));
    },
  };
}

/**
 * A full server (media services, a fake Lidarr, the OAuth and MCP routes) listening on a loopback
 * port, so the real MCP SDK client talks to `/mcp` over HTTP. Library: "Music" (the Lidarr
 * library) with two albums, a "Hidden" music library nobody is granted, and a book library.
 */
export async function makeMcpEnv(opts: { admin?: boolean } = {}) {
  const e: LidarrEnv = await makeLidarrEnv({ mcp: { admin: opts.admin ?? true }, shares: {} });
  const kit = await makeMcpKit(e);

  const alpha = seedAlbum(e, {
    libraryId: e.lib.id,
    title: "Alpha Record",
    albumArtist: "The Alphas",
    year: 2001,
    tracks: [
      { title: "One", genres: ["Rock"], durationMs: 200_000 },
      { title: "Two", genres: ["Rock"] },
      { title: "Three", genres: ["Rock", "Pop"] },
    ],
  });
  const beta = seedAlbum(e, {
    libraryId: e.lib.id,
    title: "Beta Sessions",
    albumArtist: "The Betas",
    year: 2005,
    tracks: [
      { title: "Four", genres: ["Pop"] },
      { title: "Five", genres: ["Pop"] },
    ],
  });
  const hiddenLib = e.svc.libraries.create({ name: "Hidden", kind: "music", prefix: "hidden/" });
  const hidden = seedAlbum(e, {
    libraryId: hiddenLib.id,
    title: "Secret Stash",
    albumArtist: "Nobody",
    tracks: [{ title: "Hush" }],
  });
  const bookLib = e.svc.libraries.create({ name: "Books", kind: "book", prefix: "books/" });
  const book = e.seed({
    libraryId: bookLib.id,
    sourceKey: "books/b1/",
    title: "Book One",
    authors: ["An Author"],
    files: [{ key: "books/b1/1.mp3", size: 1000, durationMs: 600_000 }],
  });

  const mem = await e.member("mem1", "auto");
  e.svc.libraries.setGrant({ libraryId: bookLib.id, userId: mem.id, role: "listener" });
  const other = await e.member("other1", "off", { grant: false });

  return {
    ...kit,
    e,
    alpha,
    beta,
    hidden,
    hiddenLib,
    bookLib,
    book,
    mem,
    other,
    async close() {
      await kit.closeClients();
      await e.close();
    },
  };
}

export type McpEnvT = Awaited<ReturnType<typeof makeMcpEnv>>;
