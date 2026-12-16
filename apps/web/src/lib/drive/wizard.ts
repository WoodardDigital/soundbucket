/**
 * Pure wizard logic (PHASE6-SPEC 6b.3): field validation, folder-link parsing (mirrors the server's
 * rules for the preview), the service-account file pre-check and the outcome of an OAuth return.
 * No state lives here; the page holds it. Nothing here stores or logs a secret.
 */

export type WizardStep = 1 | 2 | 3 | 4 | 5;
export type ConnectMode = "byo" | "service_account" | "server";

export const SERVICE_ACCOUNT_MAX_BYTES = 64 * 1024;

const CLIENT_ID_RE = /^[A-Za-z0-9._-]{8,200}\.apps\.googleusercontent\.com$/;
const CLIENT_SECRET_RE = /^\S{8,200}$/;
const FOLDER_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;

export function validateClientId(value: string): string | null {
  const v = value.trim();
  if (!v) return "Paste the client ID from Google.";
  if (!CLIENT_ID_RE.test(v)) {
    return "A client ID ends in .apps.googleusercontent.com. Check you copied the whole thing.";
  }
  return null;
}

export function validateClientSecret(value: string): string | null {
  const v = value.trim();
  if (!v) return "Paste the client secret from Google.";
  if (!CLIENT_SECRET_RE.test(v)) return "That client secret doesn't look right. Check the copy.";
  return null;
}

/**
 * Folder link or id to a folder id, or null. Accepts `…/folders/<id>` (with or without `/u/0/`),
 * `?id=<id>`, or a bare id. Anything else is rejected before a request is made.
 */
export function parseFolderLink(value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  const path = /\/folders\/([A-Za-z0-9_-]{10,200})/.exec(v);
  if (path) return path[1] ?? null;
  const query = /[?&]id=([A-Za-z0-9_-]{10,200})/.exec(v);
  if (query) return query[1] ?? null;
  if (FOLDER_ID_RE.test(v)) return v;
  return null;
}

export function validateFolderLink(value: string): string | null {
  if (!value.trim()) return "Paste the link to the folder in Google Drive.";
  return parseFolderLink(value)
    ? null
    : "That doesn't look like a Google Drive folder link. Open the folder in Drive and copy the address from the browser bar.";
}

export type ServiceAccountFileResult = { ok: true; saEmail: string } | { ok: false; error: string };

/**
 * Pre-check of the downloaded key file, before it is sent. Checks size, JSON, `type` and the
 * account email's shape. The key itself is never kept: the caller drops the text after the call.
 */
export function checkServiceAccountFile(file: {
  size: number;
  text: string;
}): ServiceAccountFileResult {
  if (file.size === 0)
    return { ok: false, error: "That file is empty. Choose the .json key file." };
  if (file.size > SERVICE_ACCOUNT_MAX_BYTES) {
    return {
      ok: false,
      error: "That file is too large for a service account key. Choose the .json key file.",
    };
  }
  let data: unknown;
  try {
    data = JSON.parse(file.text);
  } catch {
    return { ok: false, error: "That file isn't JSON. Choose the .json key file Google gave you." };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { ok: false, error: "That file isn't a service account key." };
  }
  const obj = data as Record<string, unknown>;
  if (obj.type !== "service_account") {
    return { ok: false, error: "That JSON isn't a service account key (its type is wrong)." };
  }
  const email = typeof obj.client_email === "string" ? obj.client_email : "";
  if (!/^[^\s@]+@[^\s@]+\.iam\.gserviceaccount\.com$/.test(email)) {
    return { ok: false, error: "That key file has no service account email in it." };
  }
  return { ok: true, saEmail: email };
}

/** The query the Google redirect lands on: `/library/drive/connect?connection=<id>&result=ok|denied|error`. */
export type OAuthReturn =
  | { kind: "none" }
  | { kind: "ok"; connectionId: string }
  | { kind: "denied"; connectionId: string }
  | { kind: "error"; connectionId: string };

export function parseOAuthReturn(search: { get(name: string): string | null }): OAuthReturn {
  const connectionId = search.get("connection");
  const result = search.get("result");
  if (!connectionId) return { kind: "none" };
  if (result === "ok") return { kind: "ok", connectionId };
  if (result === "denied") return { kind: "denied", connectionId };
  if (result === "error") return { kind: "error", connectionId };
  return { kind: "none" };
}

/** The step to show after the wizard loads a connection (resume after a return or a reload). */
export function resumeStep(args: { status: string; libraryCount: number }): WizardStep {
  if (args.status !== "connected") return 3;
  return args.libraryCount > 0 ? 5 : 4;
}

/** Whether Continue on step 1 is allowed. */
export function canLeaveDisclosure(acknowledged: boolean): boolean {
  return acknowledged;
}

// ---- folder browser (DRIVE-SIGNIN-SPEC S3) ----

export type BrowseTab = "my" | "shared";
export type Crumb = { id: string; name: string };

/** The first crumb of a tab. A service account's "root" is what was shared with it. */
export function rootCrumb(tab: BrowseTab, mode: ConnectMode | null): Crumb {
  if (tab === "shared") return { id: "shared", name: "Shared drives" };
  return mode === "service_account"
    ? { id: "root", name: "Shared with this account" }
    : { id: "root", name: "My Drive" };
}

/** Open a folder: add it to the path (opening the folder already at the end changes nothing). */
export function pushCrumb(crumbs: Crumb[], next: Crumb): Crumb[] {
  if (crumbs[crumbs.length - 1]?.id === next.id) return crumbs;
  return [...crumbs, next];
}

/** Tap a crumb: go back to it, dropping everything after it. An out-of-range index changes nothing. */
export function popToCrumb(crumbs: Crumb[], index: number): Crumb[] {
  if (index < 0 || index >= crumbs.length) return crumbs;
  return crumbs.slice(0, index + 1);
}

/** "Use this folder" is only for a real folder, not the My Drive root or the Shared drives list. */
export function canUseFolder(crumbs: Crumb[]): boolean {
  return crumbs.length > 1;
}

/**
 * Whether step 4 shows the folder browser by default: the server must offer it (`browse`), and the
 * "server app at file scope" case cannot see the user's folders at all.
 */
export function browserAvailable(args: {
  browse: boolean | undefined;
  mode: ConnectMode | null;
  serverScopeLevel: string | null | undefined;
}): boolean {
  if (args.browse !== true) return false;
  return !serverFileScope(args.mode, args.serverScopeLevel);
}

/** Server app with the narrow `file` scope: SoundBucket makes its own folder and asks for none. */
export function serverFileScope(
  mode: ConnectMode | null,
  serverScopeLevel: string | null | undefined,
): boolean {
  return mode === "server" && serverScopeLevel === "file";
}

// ---- library kind choice (DRIVE-PODCASTS-SPEC P4) ----

export type LibraryKindChoice = "music" | "book" | "sermon" | "podcast";
export type KindOption = {
  value: LibraryKindChoice;
  label: string;
  disabled: boolean;
  /** Why it can't be picked (disabled options only). */
  reason: string | null;
  /** One line of help shown under the option. */
  help: string | null;
};

/**
 * The options after the folder check. Podcasts is offered only when the server says `podcastAllowed`
 * (an older server omits it, so Podcasts is left out); when it says false the option is shown but
 * disabled with the reason. Without a folder check (app folder) nothing says Podcasts is allowed.
 */
export function kindOptions(check: {
  podcastAllowed?: boolean;
  writeBlockedReason?: string | null;
}): KindOption[] {
  const out: KindOption[] = [
    { value: "music", label: "Music", disabled: false, reason: null, help: null },
    { value: "book", label: "Audiobooks", disabled: false, reason: null, help: null },
    {
      value: "sermon",
      label: "Sermons",
      disabled: false,
      reason: null,
      help: SERMON_HELP,
    },
  ];
  if (check.podcastAllowed === true) {
    out.push({
      value: "podcast",
      label: "Podcasts",
      disabled: false,
      reason: null,
      help: PODCAST_HELP,
    });
  } else if (check.podcastAllowed === false) {
    out.push({
      value: "podcast",
      label: "Podcasts",
      disabled: true,
      reason: podcastBlockedReason(check.writeBlockedReason),
      help: null,
    });
  }
  return out;
}

export const SERMON_HELP = "Each file is its own sermon. Top folders are preachers.";

export const PODCAST_HELP =
  "New episodes you choose to keep are saved into this folder in your Google Drive.";

/** Plain reason Podcasts is greyed out, from the folder check's write-blocked reason. */
export function podcastBlockedReason(reason: string | null | undefined): string {
  switch (reason) {
    case "server_read_only":
      return "Podcasts need to save files to your Google Drive, and that is turned off on this server.";
    case "service_account_needs_shared_drive":
      return "Podcasts need a Google Workspace Shared Drive when you connect with a service account.";
    case "read_only_scope":
      return "Podcasts are saved into the folder, so SoundBucket needs permission to add files. Reconnect with uploads allowed.";
    default:
      return "Podcasts are saved into the folder, so SoundBucket needs permission to add files there. Pick a folder you can write to.";
  }
}

/** The kind to create with: the choice, unless it isn't allowed for this folder (then Music). */
export function effectiveKind(
  choice: LibraryKindChoice,
  check: { podcastAllowed?: boolean } | null,
): LibraryKindChoice {
  if (choice === "podcast" && check?.podcastAllowed !== true) return "music";
  return choice;
}
