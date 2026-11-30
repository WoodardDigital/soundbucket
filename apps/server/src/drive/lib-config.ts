import type { Library } from "../db/schema.js";

/** `libraries.storage_config_json` of a Drive library. No secrets, ever. */
export interface DriveLibraryConfig {
  rootId: string;
  rootName: string;
  driveId: string | null;
  driveType: "my" | "shared";
  writable: boolean;
  writeBlockedReason: string | null;
  scopeLevel: "read" | "write" | "file";
  includePicks: boolean;
}

export class LibraryConfigError extends Error {
  constructor() {
    super("drive library has no usable storage configuration");
    this.name = "LibraryConfigError";
  }
}

export function parseLibraryConfig(json: string | null): DriveLibraryConfig {
  try {
    const v = JSON.parse(json ?? "") as Partial<DriveLibraryConfig>;
    if (typeof v.rootId !== "string" || !/^[A-Za-z0-9_-]{6,100}$/.test(v.rootId)) {
      throw new LibraryConfigError();
    }
    return {
      rootId: v.rootId,
      rootName: typeof v.rootName === "string" ? v.rootName : "",
      driveId: typeof v.driveId === "string" ? v.driveId : null,
      driveType: v.driveType === "shared" ? "shared" : "my",
      writable: v.writable === true,
      writeBlockedReason: typeof v.writeBlockedReason === "string" ? v.writeBlockedReason : null,
      scopeLevel: v.scopeLevel === "write" || v.scopeLevel === "file" ? v.scopeLevel : "read",
      includePicks: v.includePicks === true,
    };
  } catch {
    throw new LibraryConfigError();
  }
}

/** The virtual key prefix of a Drive library; never sent to Google. */
export const drivePrefix = (libraryId: string): string => `drive/${libraryId}/`;

export type DriveLibraryRow = Pick<
  Library,
  "id" | "prefix" | "storageType" | "credentialId" | "ownerUserId" | "storageConfigJson"
>;
