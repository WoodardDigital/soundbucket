import { describe, expect, it } from "vitest";
import { ApiError } from "$lib/api/client";
import { allGuideSteps, IN_PRODUCTION_WARNING, ownAppGuide, serviceAccountGuide } from "./guides";
import * as m from "./messages";
import {
  DRIVE_UPLOAD_REASONS,
  driveErrorMessage,
  reconnectText,
  uploadReasonAction,
  uploadReasonText,
} from "./messages";
import * as w from "./wizard";
import {
  browserAvailable,
  canUseFolder,
  checkServiceAccountFile,
  parseFolderLink,
  parseOAuthReturn,
  popToCrumb,
  pushCrumb,
  resumeStep,
  rootCrumb,
  serverFileScope,
  validateClientId,
  validateClientSecret,
} from "./wizard";

const REDIRECT = "https://sb.example.ts.net/api/drive/oauth/callback";
const DAY = 24 * 60 * 60 * 1000;

describe("guides.ts", () => {
  it("every step has text, and the redirect URI is substituted into the copy step", () => {
    for (const s of allGuideSteps(REDIRECT)) {
      expect(s.text.trim().length, s.text).toBeGreaterThan(0);
    }
    const copies = ownAppGuide(REDIRECT)
      .steps.map((s) => s.copy)
      .filter(Boolean);
    expect(copies).toEqual([REDIRECT]);
    expect(ownAppGuide(REDIRECT).steps.some((s) => s.text.includes("<redirectUri>"))).toBe(false);
  });

  it("falls back to a readable placeholder when the server has no redirect address", () => {
    const copy = ownAppGuide("").steps.find((s) => s.copy)?.copy ?? "";
    expect(copy.length).toBeGreaterThan(0);
    expect(copy).not.toBe("");
  });

  it("states the In production warning in the A guide, pinned as the warning", () => {
    expect(ownAppGuide(REDIRECT).warning).toBe(IN_PRODUCTION_WARNING);
    expect(IN_PRODUCTION_WARNING).toContain("In production");
    expect(IN_PRODUCTION_WARNING).toContain("7 days");
    expect(ownAppGuide(REDIRECT).steps.some((s) => s.text.includes("In production"))).toBe(true);
  });

  it("tells the Shared Drive limit in the B guide", () => {
    const b = serviceAccountGuide();
    expect(b.warning).toContain("Shared Drive");
    expect(b.steps.some((s) => s.text.includes("Content manager"))).toBe(true);
  });

  it("opens Console links only from data (no link is opened automatically)", () => {
    for (const s of allGuideSteps(REDIRECT)) {
      if (s.open) expect(s.open.href.startsWith("https://")).toBe(true);
    }
  });
});

describe("messages.ts", () => {
  const CODES = [
    "drive_disabled",
    "drive_mode_unavailable",
    "drive_not_allowed",
    "drive_limit",
    "drive_needs_reconnect",
    "drive_scope_insufficient",
    "drive_write_unavailable",
    "part_out_of_order",
    "upload_restart",
    "invalid_service_account_key",
    "invalid_client",
    "drive_folder_invalid",
    "drive_folder_not_allowed",
    "oauth_state_invalid",
    "no_refresh_token",
    "oauth_denied",
    "too_many_streams",
    "drive_rate_limited",
    "drive_download_quota",
    "library_unavailable",
    "drive_upstream_error",
  ];

  it("maps every 6a.13 Drive error code to a sentence", () => {
    for (const code of CODES) {
      const msg = driveErrorMessage(new ApiError({ kind: "http", status: 409, code }));
      expect(msg, code).not.toBeNull();
      expect(msg, code).not.toBe(code);
    }
  });

  it("returns null for non-Drive and network errors so the shared messages apply", () => {
    expect(
      driveErrorMessage(new ApiError({ kind: "http", status: 401, code: "unauthorized" })),
    ).toBeNull();
    expect(driveErrorMessage(new ApiError({ kind: "network" }))).toBeNull();
    expect(driveErrorMessage(new Error("x"))).toBeNull();
  });

  it("explains every upload-unavailable reason in plain words, with the matching action", () => {
    for (const r of DRIVE_UPLOAD_REASONS) {
      const text = uploadReasonText(r);
      expect(text, r).not.toMatch(/^drive_|_/);
      expect(text.length, r).toBeGreaterThan(10);
    }
    expect(uploadReasonText("made_up")).toBe(
      "Uploads aren't available for this library right now.",
    );
    expect(uploadReasonAction("drive_needs_reconnect")).toBe("reconnect");
    expect(uploadReasonAction("drive_read_scope")).toBe("reconnect");
    expect(uploadReasonAction("service_account_needs_shared_drive")).toBe("shared_drive");
    expect(uploadReasonAction("drive_storage_full")).toBeNull();
  });

  it("shows the Testing-mode 7-day hint only 6.5 to 7.5 days after connecting", () => {
    const connectedAt = 1_000_000_000_000;
    const hint = "Testing";
    expect(reconnectText("grant_revoked", connectedAt, connectedAt + 7 * DAY)).toContain(hint);
    expect(reconnectText("grant_revoked", connectedAt, connectedAt + 2 * DAY)).not.toContain(hint);
    expect(reconnectText("grant_revoked", connectedAt, connectedAt + 6 * DAY)).not.toContain(hint);
    expect(reconnectText("grant_revoked", connectedAt, null)).not.toContain(hint);
  });

  it("has a sentence for each reconnect cause", () => {
    expect(reconnectText("client")).toContain("secret");
    expect(reconnectText("secret_key_changed")).toContain("secret key");
    expect(reconnectText("unknown")).toMatch(/reconnect/i);
  });
});

describe("wizard.ts", () => {
  it("validates the client ID shape and the secret", () => {
    expect(validateClientId("")).not.toBeNull();
    expect(validateClientId("12345-abc.apps.googleusercontent.com")).toBeNull();
    expect(validateClientId("nope")).not.toBeNull();
    expect(validateClientSecret("")).not.toBeNull();
    expect(validateClientSecret("short")).not.toBeNull();
    expect(validateClientSecret("GOCSPX-abcdefgh")).toBeNull();
  });

  it("parses folder links and bare ids, and rejects junk", () => {
    const id = "1AbCdEfGhIjKlMnOp";
    expect(parseFolderLink(`https://drive.google.com/drive/folders/${id}?usp=sharing`)).toBe(id);
    expect(parseFolderLink(`https://drive.google.com/drive/u/0/folders/${id}`)).toBe(id);
    expect(parseFolderLink(`https://drive.google.com/open?id=${id}`)).toBe(id);
    expect(parseFolderLink(id)).toBe(id);
    expect(parseFolderLink("https://example.com/page")).toBeNull();
    expect(parseFolderLink("   ")).toBeNull();
  });

  const key = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      type: "service_account",
      client_email: "soundbucket@proj.iam.gserviceaccount.com",
      private_key: "not-a-real-key",
      ...over,
    });

  it("pre-checks a service account key file: size, JSON, type and email", () => {
    const ok = checkServiceAccountFile({ size: 100, text: key() });
    expect(ok).toEqual({ ok: true, saEmail: "soundbucket@proj.iam.gserviceaccount.com" });
    expect(checkServiceAccountFile({ size: 0, text: "" }).ok).toBe(false);
    expect(checkServiceAccountFile({ size: 70_000, text: key() }).ok).toBe(false);
    expect(checkServiceAccountFile({ size: 5, text: "{nope" }).ok).toBe(false);
    expect(checkServiceAccountFile({ size: 40, text: key({ type: "user" }) }).ok).toBe(false);
    expect(checkServiceAccountFile({ size: 40, text: key({ client_email: "a@b.com" }) }).ok).toBe(
      false,
    );
    expect(checkServiceAccountFile({ size: 4, text: "[]" }).ok).toBe(false);
  });

  it("reads the OAuth return from the query", () => {
    expect(parseOAuthReturn(new URLSearchParams("connection=c1&result=ok"))).toEqual({
      kind: "ok",
      connectionId: "c1",
    });
    expect(parseOAuthReturn(new URLSearchParams("connection=c1&result=denied")).kind).toBe(
      "denied",
    );
    expect(parseOAuthReturn(new URLSearchParams("connection=c1&result=error")).kind).toBe("error");
    expect(parseOAuthReturn(new URLSearchParams("result=ok")).kind).toBe("none");
    expect(parseOAuthReturn(new URLSearchParams("connection=c1&result=weird")).kind).toBe("none");
  });

  it("resumes at the right step after a reload or return", () => {
    expect(resumeStep({ status: "pending", libraryCount: 0 })).toBe(3);
    expect(resumeStep({ status: "connected", libraryCount: 0 })).toBe(4);
    expect(resumeStep({ status: "connected", libraryCount: 1 })).toBe(5);
  });
});

describe("folder browser helpers", () => {
  const root = rootCrumb("my", "byo");
  const a = { id: "folderAAAAAA1", name: "Audio" };
  const b = { id: "folderBBBBBB2", name: "Books" };

  it("pushes and pops crumbs", () => {
    const path = pushCrumb(pushCrumb([root], a), b);
    expect(path.map((c) => c.name)).toEqual(["My Drive", "Audio", "Books"]);
    expect(pushCrumb(path, b)).toBe(path);
    expect(popToCrumb(path, 1).map((c) => c.name)).toEqual(["My Drive", "Audio"]);
    expect(popToCrumb(path, 0)).toEqual([root]);
    expect(popToCrumb(path, 9)).toBe(path);
    expect(popToCrumb(path, -1)).toBe(path);
  });

  it("only a real folder can be used, not a root or the Shared drives list", () => {
    expect(canUseFolder([root])).toBe(false);
    expect(canUseFolder([rootCrumb("shared", "byo")])).toBe(false);
    expect(canUseFolder([root, a])).toBe(true);
  });

  it("names the root for a service account", () => {
    expect(rootCrumb("my", "service_account")).toEqual({
      id: "root",
      name: "Shared with this account",
    });
    expect(rootCrumb("shared", "byo")).toEqual({ id: "shared", name: "Shared drives" });
  });

  it("offers the browser only when the server has it and the scope can see folders", () => {
    expect(browserAvailable({ browse: true, mode: "byo", serverScopeLevel: null })).toBe(true);
    expect(browserAvailable({ browse: true, mode: "server", serverScopeLevel: "write" })).toBe(
      true,
    );
    expect(browserAvailable({ browse: true, mode: "server", serverScopeLevel: "file" })).toBe(
      false,
    );
    expect(browserAvailable({ browse: false, mode: "byo", serverScopeLevel: null })).toBe(false);
    expect(browserAvailable({ browse: undefined, mode: "byo", serverScopeLevel: null })).toBe(
      false,
    );
    expect(serverFileScope("server", "file")).toBe(true);
    expect(serverFileScope("byo", "file")).toBe(false);
  });

  it("has plain messages for the browse error codes", () => {
    for (const code of ["drive_browse_unavailable", "drive_not_connected"]) {
      const err = new ApiError({ kind: "http", status: 409, code });
      expect(driveErrorMessage(err)).toMatch(/\w+/);
    }
  });
});

describe("library kind options (podcasts)", () => {
  it("offers Podcasts only when allowed, disabled with a reason when not, hidden when unknown", () => {
    expect(w.kindOptions({ podcastAllowed: true }).map((o) => o.value)).toEqual([
      "music",
      "book",
      "sermon",
      "podcast",
    ]);
    const off = w.kindOptions({ podcastAllowed: false, writeBlockedReason: "server_read_only" });
    const pod = off.find((o) => o.value === "podcast");
    expect(pod?.disabled).toBe(true);
    expect(pod?.reason).toMatch(/turned off on this server/);
    expect(w.kindOptions({}).some((o) => o.value === "podcast")).toBe(false);
  });
  it("never creates a podcast unless the check allowed it", () => {
    expect(w.effectiveKind("podcast", { podcastAllowed: true })).toBe("podcast");
    expect(w.effectiveKind("podcast", { podcastAllowed: false })).toBe("music");
    expect(w.effectiveKind("podcast", null)).toBe("music");
    expect(w.effectiveKind("book", null)).toBe("book");
  });
  it("words the new error codes", () => {
    const e = (code: string) => new ApiError({ kind: "http", status: 409, code });
    expect(m.driveErrorMessage(e("drive_podcast_needs_write"))).toMatch(
      /needs permission to add files/,
    );
    expect(m.driveErrorMessage(e("drive_read_only"))).toMatch(/turned off on this server/);
    expect(m.driveErrorMessage(e("storage_full"))).toMatch(/Google Drive is full/);
  });
});
