/** Plain wording for the OAuth scopes of phase 9, shared by the consent screen and the connection lists. */
import { isAdminScope } from "@soundbucket/api";

export interface ScopeInfo {
  /** Checklist heading on the consent screen. */
  title: string;
  /** One line under it. */
  detail: string;
  /** Short label for chips. */
  chip: string;
}

const INFO: Record<string, ScopeInfo> = {
  "library:read": {
    title: "See your library",
    detail:
      "Search your music, books and podcasts, and read your playlists, likes and listening history.",
    chip: "Read library",
  },
  "library:write": {
    title: "Change your playlists and likes",
    detail:
      "Create and edit playlists, like songs, follow podcasts, mark things finished. The only things it can delete are songs in your playlists and your own playlists.",
    chip: "Edit playlists",
  },
  requests: {
    title: "Request albums",
    detail: "Search for albums and ask for them, the same as the Requests page.",
    chip: "Request albums",
  },
  "admin:read": {
    title: "Look things up as an admin",
    detail: "See users, bandwidth, libraries, scans and the audit log.",
    chip: "Admin: read",
  },
  "admin:write": {
    title: "Do admin jobs",
    detail:
      "Create users and invites, give library access, start scans and handle album requests. It never deletes anything.",
    chip: "Admin: write",
  },
};

export function scopeInfo(scope: string): ScopeInfo {
  return INFO[scope] ?? { title: scope, detail: "", chip: scope };
}

/** "It can change your playlists and likes" style warning for the ticked scopes, or null. */
export function scopeWarning(scopes: readonly string[]): string | null {
  const admin = scopes.some(isAdminScope);
  const write = scopes.includes("library:write") || scopes.includes("requests");
  if (admin) {
    return "This app will be able to change things on this server as an admin. You can disconnect it at any time.";
  }
  if (write)
    return "It can change your playlists and likes, and make requests for you. It can take songs out of your playlists and delete your playlists, but nothing else.";
  return null;
}
