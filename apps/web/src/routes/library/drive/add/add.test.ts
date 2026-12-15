import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  driveStatus: vi.fn(),
  driveConnection: vi.fn(),
  driveConnections: vi.fn(),
  driveListFolders: vi.fn(),
  createUserLibrary: vi.fn(),
  scanLibrary: vi.fn(),
}));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: {
    driveStatus: h.driveStatus,
    driveConnection: h.driveConnection,
    driveConnections: h.driveConnections,
    driveListFolders: h.driveListFolders,
    createUserLibrary: h.createUserLibrary,
    scanLibrary: h.scanLibrary,
  },
}));
vi.mock("$app/state", () => ({
  page: {
    get url() {
      return new URL("https://sb.test/library/drive/add?connection=c1");
    },
    params: {},
  },
}));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import Page from "./+page.svelte";

const conn = (over: Record<string, unknown> = {}) => ({
  id: "c1",
  mode: "byo",
  label: "Mine",
  scopeLevel: "write",
  status: "connected",
  statusDetail: null,
  accountEmail: null,
  saEmail: null,
  connectedAt: 1,
  lastOkAt: null,
  libraries: [{ id: "lx", name: "Podcasts lib", rootId: "folderPodcast1" }],
  owner: { id: "u1", username: "alice" },
  ...over,
});

const ROOT = {
  parent: null,
  entries: [{ id: "topFolder0001", name: "Family", kind: "folder" }],
  nextPageToken: null,
  sharedDrivesAvailable: false,
};
const SUBS = {
  parent: { id: "topFolder0001", name: "Family" },
  entries: [
    { id: "folderMusic01", name: "Music", kind: "folder" },
    { id: "folderSermon1", name: "Sermons", kind: "folder" },
    { id: "folderMisc001", name: "Misc", kind: "folder" },
    { id: "folderPodcast1", name: "Podcasts", kind: "folder" },
  ],
  nextPageToken: null,
  sharedDrivesAvailable: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  session.me = {
    id: "u1",
    username: "alice",
    isAdmin: false,
    libraries: [{ id: "e1", name: "Music", kind: "music" }],
    preferences: {},
  } as never;
  session.refreshMe = vi.fn().mockResolvedValue(undefined);
  h.driveStatus.mockResolvedValue({ enabled: true, canConnect: true, readOnly: false });
  h.driveConnection.mockResolvedValue(conn());
  h.driveConnections.mockResolvedValue([conn()]);
  h.driveListFolders.mockImplementation(async (_c: string, parent: string) =>
    parent === "root" ? ROOT : SUBS,
  );
  h.createUserLibrary.mockImplementation(async (b: { name: string }) => ({
    library: { id: `id-${b.name}`, name: b.name },
  }));
  h.scanLibrary.mockResolvedValue({});
});
afterEach(cleanup);

async function openTop() {
  await fireEvent.click(await screen.findByRole("button", { name: /Family/ }));
  await fireEvent.click(await screen.findByRole("button", { name: "Use this folder" }));
  await screen.findByRole("list", { name: "Folders" });
}

describe("Add folders", () => {
  it("lists subfolders with kind pre-filled, a taken name changed, and used folders locked", async () => {
    render(Page);
    await openTop();
    const kind = (f: string) => screen.getByLabelText(`Type for ${f}`) as HTMLSelectElement;
    expect(kind("Music").value).toBe("music");
    expect(kind("Sermons").value).toBe("sermons");
    expect(kind("Misc").value).toBe("audiobooks");
    expect((screen.getByLabelText("Include Music") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Include Misc") as HTMLInputElement).checked).toBe(false);
    // "Music" is taken by a library the user can see, so the name carries the top folder.
    expect((screen.getByLabelText("Library name for Music") as HTMLInputElement).value).toBe(
      "Music (Family)",
    );
    expect(
      screen.getByText(/already exists, so this one was named differently/),
    ).toBeInTheDocument();
    // The Podcasts folder already roots a library: shown, not selectable.
    expect(screen.getByText("Already a library")).toBeInTheDocument();
    expect(screen.getByLabelText("Include Podcasts")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Create 2 libraries" })).toBeEnabled();
  });

  it("creates each selected folder, then scans it", async () => {
    render(Page);
    await openTop();
    await fireEvent.click(screen.getByRole("button", { name: "Create 2 libraries" }));
    await waitFor(() => expect(h.createUserLibrary).toHaveBeenCalledTimes(2));
    expect(h.createUserLibrary).toHaveBeenCalledWith({
      name: "Music (Family)",
      kind: "music",
      source: { type: "gdrive", connectionId: "c1", folder: "folderMusic01" },
    });
    expect(h.createUserLibrary).toHaveBeenCalledWith({
      name: "Sermons",
      kind: "book",
      bookLayout: "sermons",
      source: { type: "gdrive", connectionId: "c1", folder: "folderSermon1" },
    });
    await waitFor(() => expect(h.scanLibrary).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/2 of 2 created/)).toBeInTheDocument();
  });

  it("keeps going when one row fails and shows which succeeded", async () => {
    h.createUserLibrary.mockImplementation(async (b: { name: string }) => {
      if (b.name === "Sermons") {
        throw new ApiError({ kind: "http", status: 409, code: "name_taken" });
      }
      return { library: { id: `id-${b.name}`, name: b.name } };
    });
    render(Page);
    await openTop();
    await fireEvent.click(screen.getByRole("button", { name: "Create 2 libraries" }));
    expect(await screen.findByText(/1 of 2 created/)).toBeInTheDocument();
    expect(screen.getByText(/That name is already taken/)).toBeInTheDocument();
    expect(h.scanLibrary).toHaveBeenCalledTimes(1);
    // The failed row stays editable and can be retried on its own.
    const retry = screen.getByRole("button", { name: "Create 1 library" });
    expect(retry).toBeEnabled();
    const created = screen.getByText("Created").closest("li") as HTMLElement;
    expect(within(created).getByRole("link", { name: "Music (Family)" })).toBeInTheDocument();
  });

  it("explains instead of listing folders for a drive.file connection", async () => {
    h.driveConnection.mockResolvedValue(conn({ mode: "server", scopeLevel: "file" }));
    render(Page);
    expect(await screen.findByText(/can only use the SoundBucket folder/)).toBeInTheDocument();
    expect(h.driveListFolders).not.toHaveBeenCalled();
  });
});
