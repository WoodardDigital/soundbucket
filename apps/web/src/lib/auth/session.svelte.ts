/**
 * Session store. `me` is the last GET /api/me. When the server cannot be reached at start, the last
 * signed-in user (kept in IndexedDB meta, not localStorage) is used so downloads stay reachable.
 */
import type { MeResponse, UserPreferences } from "@soundbucket/api";
import { ApiError, api, setApiHooks } from "../api/client";
import { normalizeLegacyPreferences } from "../api/shared";
import { getMeta, setMeta } from "../offline/idb";
import { adoptLegacyQueue } from "../offline/progress-queue";

/** The offline snapshot may predate the theme rename (`gmusic`, `gmusicScheme`). */
function legacyPrefs(p: UserPreferences | undefined): UserPreferences {
  return (normalizeLegacyPreferences(p ?? {}) ?? {}) as UserPreferences;
}

export type SessionStatus = "unknown" | "signed-in" | "restricted" | "signed-out" | "offline";

export interface OfflineUser {
  id: string;
  username: string;
  displayName: string | null;
  /** Last known default views, so an offline start still opens where the user chose. */
  preferences?: UserPreferences;
}

/** Accounts whose sign-in has already been through `adoptLegacyQueue` in this page session. */
const adoptionChecked = new Set<string>();

class SessionStore {
  me = $state<MeResponse | null>(null);
  status = $state<SessionStatus>("unknown");
  /** Offline start: no server, but we know who used this browser last. */
  offlineUser = $state<OfflineUser | null>(null);
  /** Default views from the last offline snapshot (used only while `me` is unavailable). */
  offlinePrefs = $state<UserPreferences>({});
  /** Set when a mid-use 401 sent the user back to sign in. */
  expired = $state(false);
  /** Login challenge for the TOTP step: in memory only, never persisted. */
  challenge = $state<string | null>(null);
  /** An unusable last API call (network) feeds the offline banner. */
  networkFailed = $state(false);
  onlineFlag = $state(typeof navigator === "undefined" ? true : navigator.onLine);

  get userId(): string | null {
    return this.me?.id ?? this.offlineUser?.id ?? null;
  }
  get isAdmin(): boolean {
    return this.me?.isAdmin ?? false;
  }
  get displayName(): string {
    return (
      this.me?.displayName ||
      this.me?.username ||
      this.offlineUser?.displayName ||
      this.offlineUser?.username ||
      ""
    );
  }
  get offline(): boolean {
    return !this.onlineFlag || this.networkFailed || this.status === "offline";
  }
  /** Default views: live from /api/me, else the last offline snapshot. */
  get prefs(): UserPreferences {
    return this.me?.preferences ?? this.offlinePrefs;
  }
  /**
   * The saved default library of a kind, or null (All libraries) when none is saved or it is gone,
   * of another kind or not accessible any more.
   */
  defaultLibrary(kind: "book" | "music"): string | null {
    const id = kind === "book" ? this.prefs.booksLibrary : this.prefs.musicLibrary;
    const libs = kind === "book" ? this.bookLibraries : this.musicLibraries;
    return id && libs.some((l) => l.id === id) ? id : null;
  }
  /**
   * Every library the member can reach: the ones they listen to plus the ones they hid for their
   * own account. Management screens (uploads, Drive, library settings) use this, so hiding a
   * library never takes it out of reach of its owner or an admin.
   */
  get reachableLibraries() {
    return [...(this.me?.libraries ?? []), ...(this.me?.hiddenLibraries ?? [])];
  }
  /** Book libraries for the Books section: sermons libraries (kind `sermon`) have their own section. */
  get bookLibraries() {
    return (this.me?.libraries ?? []).filter((l) => l.kind === "book");
  }
  /** Sermons libraries the user can see (owned or granted). */
  get sermonLibraries() {
    return (this.me?.libraries ?? []).filter((l) => l.kind === "sermon");
  }
  /** Whether the Sermons section is shown: only with access to at least one sermons library. */
  get hasSermons(): boolean {
    return this.sermonLibraries.length > 0;
  }
  get musicLibraries() {
    return (this.me?.libraries ?? []).filter((l) => l.kind === "music");
  }
  get podcastLibraries() {
    return (this.me?.libraries ?? []).filter((l) => l.kind === "podcast");
  }
  /** Server admin, or library admin on at least one podcast library: may add and manage feeds. */
  get managedPodcastLibraries() {
    return this.isAdmin
      ? this.podcastLibraries
      : this.podcastLibraries.filter((l) => l.role === "library_admin");
  }
  get canManagePodcasts(): boolean {
    return this.managedPodcastLibraries.length > 0;
  }
  get canDownloadAnyMusic(): boolean {
    return this.musicLibraries.some((l) => l.canDownload);
  }
  get canDownloadAny(): boolean {
    return [...this.bookLibraries, ...this.sermonLibraries].some((l) => l.canDownload);
  }

  /** Libraries the user may upload to (podcasts never take uploads). Admins may upload to any. */
  get uploadLibraries() {
    return this.reachableLibraries.filter(
      (l) => l.kind !== "podcast" && (this.isAdmin || l.canUpload === true),
    );
  }
  get uploadsInfo() {
    return this.me?.uploads ?? null;
  }
  /** Why uploads are off, or null when they work. */
  get uploadsOff(): "read_only" | "disabled" | null {
    const u = this.me?.uploads;
    return u && !u.available ? (u.unavailableReason ?? "disabled") : null;
  }
  get canCreateLibraries(): boolean {
    return this.me?.uploads?.canCreateLibraries === true;
  }
  /**
   * The Library tab's Upload row: `hidden`, `on`, or `off` (admins see the "Turned off" explanation
   * when storage is read-only or uploads are disabled; everyone else sees nothing).
   */
  get uploadRow(): "hidden" | "on" | "off" {
    const u = this.me?.uploads;
    if (!this.me || !u) return "hidden";
    if (!u.available) return this.isAdmin ? "off" : "hidden";
    return this.uploadLibraries.length > 0 || u.canCreateLibraries ? "on" : "hidden";
  }

  /** Take the server's answer to a preferences save and keep the offline snapshot current. */
  async applyPreferences(preferences: UserPreferences): Promise<void> {
    if (!this.me) return;
    // The saved hidden list is the truth: move libraries between `libraries` and `hiddenLibraries`
    // now, so a later toggle never starts from a stale set even if the /api/me refresh fails.
    const hidden = new Set(preferences.hiddenLibraries ?? []);
    const all = [...this.me.libraries, ...(this.me.hiddenLibraries ?? [])];
    this.me = {
      ...this.me,
      preferences,
      libraries: all.filter((l) => !hidden.has(l.id)),
      hiddenLibraries: all.filter((l) => hidden.has(l.id)),
    };
    try {
      await setMeta("lastUser", {
        id: this.me.id,
        username: this.me.username,
        displayName: this.me.displayName,
        preferences,
      });
    } catch {
      // IndexedDB unavailable
    }
  }

  /** Re-read /api/me without ever signing the user out or going offline on failure. */
  async refreshMe(): Promise<void> {
    try {
      await this.setMe(await api.me());
    } catch {
      // keep what we have; quota is decoration until the next successful refresh
    }
  }

  /** Remember a fresh session (login, setup, invite accept, me refresh). */
  async setMe(me: MeResponse): Promise<void> {
    this.me = me;
    this.status = me.mfaSetupRequired ? "restricted" : "signed-in";
    this.expired = false;
    this.challenge = null;
    this.networkFailed = false;
    try {
      await setMeta("lastUser", {
        id: me.id,
        username: me.username,
        displayName: me.displayName,
        preferences: me.preferences ?? {},
      });
      if (!adoptionChecked.has(me.id)) {
        await adoptLegacyQueue(me.id);
        adoptionChecked.add(me.id);
      }
    } catch {
      // IndexedDB unavailable: the app still works online
    }
  }

  /** Fetch /api/me. Returns the resulting status; never throws. */
  async refresh(): Promise<SessionStatus> {
    try {
      await this.setMe(await api.me());
    } catch (err) {
      if (err instanceof ApiError && err.isNetwork) {
        this.me = null;
        const last = await getMeta<OfflineUser>("lastUser").catch(() => undefined);
        this.offlineUser = last ?? null;
        this.offlinePrefs = legacyPrefs(last?.preferences);
        this.status = last ? "offline" : "signed-out";
      } else {
        this.me = null;
        this.status = "signed-out";
      }
    }
    return this.status;
  }

  clear(): void {
    this.me = null;
    // Not the offline fallback either: nothing recorded while signed out may be queued under them.
    this.offlineUser = null;
    this.status = "signed-out";
    this.challenge = null;
  }

  /** The API returned 401 mid-use. Caches in memory are dropped by listeners; downloads and queues stay. */
  expire(): void {
    if (this.status === "signed-out") return;
    this.clear();
    this.expired = true;
  }
}

export const session = new SessionStore();

let hooked = false;
/** Wire the API client hooks to the session store. Call once from the root layout. */
export function installApiHooks(onExpired: () => void): void {
  if (hooked) return;
  hooked = true;
  setApiHooks({
    onUnauthorized: () => {
      if (session.status === "signed-in" || session.status === "restricted") {
        session.expire();
        onExpired();
      }
    },
    onNetworkState: (failed) => {
      session.networkFailed = failed;
    },
  });
}
