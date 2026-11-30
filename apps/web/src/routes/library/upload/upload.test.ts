import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/api/client", async (orig) => {
  const real = await orig<typeof import("$lib/api/client")>();
  const fns = [
    "createUpload",
    "upload",
    "uploads",
    "completeUpload",
    "abortUpload",
    "cancelUploadFile",
    "uploaded",
    "deleteUploadedGroup",
    "createUserLibrary",
    "me",
  ];
  return { ...real, api: Object.fromEntries(fns.map((f) => [f, vi.fn()])) };
});
vi.mock("$lib/upload/part-client", () => ({ putPart: vi.fn(() => new Promise(() => {})) }));

import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { toast } from "$lib/ui/toast.svelte";
import { putPart } from "$lib/upload/part-client";
import { uploads } from "$lib/upload/queue.svelte";
import Upload from "./+page.svelte";

const a = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const put = putPart as unknown as ReturnType<typeof vi.fn>;

const lib = (id: string, name: string, kind: string, over = {}) => ({
  id,
  name,
  kind,
  role: "listener",
  canDownload: true,
  canUpload: true,
  owned: false,
  ...over,
});
const info = (over = {}) => ({
  available: true,
  unavailableReason: null,
  canCreateLibraries: false,
  createUnavailableReason: "no_allowance",
  chunkBytes: 52_428_800,
  maxFileBytes: 4_294_967_296,
  maxFiles: 500,
  ...over,
});
const quota = (over = {}) => ({
  maxLibraries: 0,
  ownedLibraries: 0,
  maxStorageBytes: 10_000_000_000,
  usedBytes: 3_200_000_000,
  unlimited: false,
  ...over,
});
function setMe(over: Record<string, unknown> = {}) {
  session.me = {
    id: "u1",
    username: "ben",
    displayName: "Ben",
    isAdmin: false,
    totpEnabled: true,
    mfaSetupRequired: false,
    libraries: [lib("l1", "Classics", "book"), lib("l2", "Family", "music")],
    quota: quota(),
    uploads: info(),
    ...over,
  } as never;
  session.status = "signed-in";
}
const mkSession = (files: { name: string; size: number }[], over = {}) => ({
  id: "s1",
  libraryId: "l1",
  status: "open",
  chunkBytes: 10,
  declaredBytes: files.reduce((n, f) => n + f.size, 0),
  createdAt: 0,
  updatedAt: 0,
  expiresAt: 0,
  hints: {},
  scan: null,
  files: files.map((f, i) => ({
    id: `f${i + 1}`,
    name: f.name,
    kind: "audio",
    size: f.size,
    chunkCount: Math.ceil(f.size / 10),
    status: "pending",
    rejectCode: null,
    folder: null,
    itemId: null,
  })),
  ...over,
});
const file = (name: string, size = 25) => new File([new Uint8Array(size)], name);
const chooseFiles = (files: File[], label = "Choose files to upload") =>
  fireEvent.change(screen.getByLabelText(label), { target: { files } });

beforeEach(() => {
  uploads.dispose();
  uploads.stopped = null;
  uploads.paused = null;
  session.onlineFlag = true;
  session.networkFailed = false;
  for (const f of Object.values(a)) f.mockReset();
  put.mockClear();
  vi.spyOn(session, "refreshMe").mockResolvedValue();
  a.uploads.mockResolvedValue({ uploads: [] });
  a.uploaded.mockResolvedValue({ groups: [], total: 0 });
  setMe();
});
afterEach(() => {
  cleanup();
  uploads.dispose();
  vi.restoreAllMocks();
});

describe("Upload screen states", () => {
  it("shows an empty state with no libraries", async () => {
    setMe({ libraries: [] });
    render(Upload);
    expect(
      await screen.findByText("You can upload to libraries where an admin has allowed it."),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("Choose files to upload")).toBeNull();
    expect(screen.queryByRole("button", { name: "New library" })).toBeNull();
  });

  it("offers New library when the user may create one", async () => {
    setMe({
      libraries: [],
      uploads: info({ canCreateLibraries: true, createUnavailableReason: null }),
    });
    render(Upload);
    expect(await screen.findByRole("button", { name: "New library" })).toBeEnabled();
  });

  it("lists only upload libraries, labelled by kind, with the kind hint", async () => {
    setMe({
      libraries: [
        lib("l1", "Classics", "book"),
        lib("l2", "Family", "music"),
        lib("l3", "Shows", "podcast"),
        lib("l4", "Locked", "book", { canUpload: false }),
      ],
    });
    render(Upload);
    const select = (await screen.findByLabelText("Upload to library")) as HTMLSelectElement;
    expect([...select.options].map((o) => o.text)).toEqual([
      "Classics (audiobooks)",
      "Family (music)",
    ]);
    expect(screen.getByText("Audiobooks: one book per upload.")).toBeInTheDocument();
    await fireEvent.change(select, { target: { value: "l2" } });
    expect(screen.getByText("Music: songs are filed by their tags.")).toBeInTheDocument();
  });

  it("shows the quota line and 'No storage limit' for admins", async () => {
    render(Upload);
    expect(await screen.findByText("3.2 GB of 10 GB used · 6.8 GB free")).toBeInTheDocument();
    cleanup();
    setMe({
      isAdmin: true,
      quota: quota({ unlimited: true, maxStorageBytes: null, maxLibraries: null }),
    });
    render(Upload);
    expect(await screen.findByText("No storage limit")).toBeInTheDocument();
    expect(screen.getByLabelText("Choose files to upload")).toBeEnabled();
  });

  it("blocks the picker with no storage allowance", async () => {
    setMe({ quota: quota({ maxStorageBytes: 0, usedBytes: 0 }) });
    render(Upload);
    expect(
      await screen.findByText("You don't have storage allowance yet. Ask an admin."),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Choose files to upload")).toBeDisabled();
  });

  it("flags an over-limit user", async () => {
    setMe({ quota: quota({ usedBytes: 11_000_000_000 }) });
    render(Upload);
    expect(
      await screen.findByText("Over your limit. New uploads are blocked."),
    ).toBeInTheDocument();
  });

  it("replaces everything with the read-only explanation and sends no request", async () => {
    setMe({ uploads: info({ available: false, unavailableReason: "read_only" }) });
    render(Upload);
    expect(await screen.findByText("Uploads are turned off.")).toBeInTheDocument();
    expect(screen.getByText("This server's storage is read-only.")).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Back to Library" })).toHaveLength(2);
    expect(screen.queryByLabelText("Choose files to upload")).toBeNull();
    expect(screen.queryByLabelText("Upload to library")).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    for (const f of Object.values(a)) expect(f).not.toHaveBeenCalled();
  });

  it("explains an admin-disabled server", async () => {
    setMe({ uploads: info({ available: false, unavailableReason: "disabled" }) });
    render(Upload);
    expect(await screen.findByText("An admin has turned uploads off.")).toBeInTheDocument();
  });

  it("shows the offline banner and disables Choose files", async () => {
    session.onlineFlag = false;
    render(Upload);
    expect(
      await screen.findByText("You're offline. Uploads need a connection."),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Choose files to upload")).toBeDisabled();
  });

  it("uses the configured chunk size in the hint", async () => {
    setMe({ uploads: info({ chunkBytes: 10_000_000 }) });
    render(Upload);
    expect(await screen.findByText(/chunks of 10 MB/)).toBeInTheDocument();
  });
});

describe("batch details and starting", () => {
  it("prefills the book title and builds hints", async () => {
    a.createUpload.mockResolvedValue(mkSession([{ name: "01 - Moby Dick.m4b", size: 25 }]));
    render(Upload);
    await screen.findByLabelText("Choose files to upload");
    await chooseFiles([file("01 - Moby Dick.m4b")]);
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Moby Dick");
    expect(screen.getByLabelText("Number in series")).toBeInTheDocument();
    expect(screen.getByLabelText("Narrator")).toBeInTheDocument();
    expect(screen.getByLabelText("Year")).toBeInTheDocument();
    expect(screen.getByText(/One audiobook per upload/)).toBeInTheDocument();
    await fireEvent.input(screen.getByLabelText("Author"), { target: { value: " Melville " } });
    await fireEvent.click(screen.getByRole("button", { name: "Start upload" }));
    await waitFor(() =>
      expect(a.createUpload).toHaveBeenCalledWith({
        libraryId: "l1",
        files: [{ name: "01 - Moby Dick.m4b", size: 25 }],
        hints: { title: "Moby Dick", author: "Melville" },
      }),
    );
    expect(await screen.findByText("Moby Dick · 1 file")).toBeInTheDocument();
    expect(await screen.findByText(/Chunk 1 of 3/)).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "01 - Moby Dick.m4b" })).toHaveAttribute(
      "aria-valuenow",
      "0",
    );
  });

  it("shows Artist and Album for music, with the file list", async () => {
    render(Upload);
    await fireEvent.change(await screen.findByLabelText("Upload to library"), {
      target: { value: "l2" },
    });
    await chooseFiles([file("a.mp3", 2000), file("b.flac", 3_000_000)]);
    expect(screen.getByLabelText("Artist")).toBeInTheDocument();
    expect(screen.getByLabelText("Album")).toBeInTheDocument();
    expect(screen.getByText("Only needed for files without tags.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Title")).toBeNull();
    const list = screen.getByRole("list", { name: "Chosen files" });
    expect(within(list).getByText("a.mp3")).toBeInTheDocument();
    expect(within(list).getByText("3 MB")).toBeInTheDocument();
  });

  it("blocks Start on invalid files, and removing the bad one unblocks it", async () => {
    render(Upload);
    await screen.findByLabelText("Choose files to upload");
    await chooseFiles([file("book.m4b"), file("notes.txt")]);
    expect(screen.getByText("Not an audiobook file type")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start upload" })).toBeDisabled();
    await fireEvent.click(screen.getByRole("button", { name: "Remove notes.txt" }));
    expect(screen.getByRole("button", { name: "Start upload" })).toBeEnabled();
  });

  it("blocks Start when the files exceed the remaining allowance", async () => {
    setMe({ quota: quota({ maxStorageBytes: 1000, usedBytes: 900 }) });
    render(Upload);
    await screen.findByLabelText("Choose files to upload");
    await chooseFiles([file("a.m4b", 500)]);
    expect(screen.getByRole("alert")).toHaveTextContent("Not enough storage allowance");
    expect(screen.getByRole("button", { name: "Start upload" })).toBeDisabled();
  });

  it("reports a refused start in plain words", async () => {
    a.createUpload.mockRejectedValue(
      new ApiError({ kind: "http", status: 403, code: "upload_forbidden" }),
    );
    render(Upload);
    await screen.findByLabelText("Choose files to upload");
    await chooseFiles([file("a.m4b")]);
    await fireEvent.click(screen.getByRole("button", { name: "Start upload" }));
    expect(await screen.findByText("You can't upload to that library.")).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
  });
});

describe("queue", () => {
  const libInfo = { id: "l1", name: "Classics", kind: "book" as const };

  it("renders each file state, the Open link, Retry and Remove", async () => {
    const s = mkSession(
      [
        { name: "done.m4b", size: 10 },
        { name: "bad.m4b", size: 10 },
        { name: "wait.m4b", size: 10 },
        { name: "verify.m4b", size: 10 },
      ],
      { status: "complete" },
    );
    s.files[0] = { ...s.files[0], status: "committed", itemId: "b1", folder: "A/B/" } as never;
    s.files[1] = { ...s.files[1], status: "rejected", rejectCode: "unplayable_codec" } as never;
    s.files[3] = { ...s.files[3], status: "verifying" } as never;
    render(Upload);
    await screen.findByLabelText("Choose files to upload");
    uploads.follow(s as never, libInfo, "Book");
    expect(await screen.findByText("Added")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open done.m4b" })).toHaveAttribute(
      "href",
      "/books/b1",
    );
    expect(screen.getByText("This audio format can't be played in a browser")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove bad.m4b" })).toBeInTheDocument();
    expect(screen.getByText("Verifying")).toBeInTheDocument();
    expect(screen.getByText("Book · 4 files")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Clear finished" }));
    expect(screen.getByText("The queue is empty.")).toBeInTheDocument();
  });

  it("opens an album for music items", async () => {
    const s = mkSession([{ name: "t.mp3", size: 10 }], { status: "complete", libraryId: "l2" });
    s.files[0] = { ...s.files[0], status: "committed", itemId: "alb1" } as never;
    render(Upload);
    await screen.findByLabelText("Choose files to upload");
    uploads.follow(s as never, { id: "l2", name: "Family", kind: "music" }, "Music");
    expect(await screen.findByRole("link", { name: "Open t.mp3" })).toHaveAttribute(
      "href",
      "/music/albums/alb1",
    );
  });

  it("has a polite live region for results", async () => {
    render(Upload);
    await screen.findByLabelText("Choose files to upload");
    const live = document.querySelector("[aria-live='polite']");
    expect(live).not.toBeNull();
  });
});

describe("resume card", () => {
  it("shows an unfinished upload and continues from receivedParts with the files chosen again", async () => {
    const s = mkSession(
      [
        { name: "a.mp3", size: 50 },
        { name: "b.mp3", size: 10 },
      ],
      { hints: { title: "Moby-Dick" } },
    );
    s.files[0] = { ...s.files[0], status: "uploading", receivedParts: [1, 2] } as never;
    a.uploads.mockResolvedValue({ uploads: [s] });
    a.upload.mockResolvedValue(s);
    render(Upload);
    expect(
      await screen.findByText("Unfinished upload · Moby-Dick · 2 of 6 chunks sent"),
    ).toBeInTheDocument();
    await fireEvent.change(screen.getByLabelText("Choose the files again: Moby-Dick"), {
      target: { files: [file("a.mp3", 50), file("b.mp3", 10), file("zzz.mp3", 3)] },
    });
    await waitFor(() => expect(put).toHaveBeenCalled());
    const parts = put.mock.calls.map((c) => c[0].url.split("/parts/")[1]);
    expect(parts.slice(0, 2)).toEqual(["3", "4"]);
    await waitFor(() => expect(screen.queryByText(/Unfinished upload ·/)).toBeNull());
  });

  it("says so when nothing matches", async () => {
    const s = mkSession([{ name: "a.mp3", size: 50 }]);
    a.uploads.mockResolvedValue({ uploads: [s] });
    a.upload.mockResolvedValue(s);
    render(Upload);
    await screen.findByText(/Unfinished upload ·/);
    await fireEvent.change(screen.getByLabelText(/Choose the files again/), {
      target: { files: [file("a.mp3", 49)] },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("None of those files match");
    expect(put).not.toHaveBeenCalled();
  });

  it("discards an unfinished upload", async () => {
    const s = mkSession([{ name: "a.mp3", size: 50 }]);
    a.uploads.mockResolvedValue({ uploads: [s] });
    a.abortUpload.mockResolvedValue(undefined);
    render(Upload);
    await fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(a.abortUpload).toHaveBeenCalledWith("s1"));
    await waitFor(() => expect(screen.queryByText(/Unfinished upload ·/)).toBeNull());
  });
});

describe("Your uploads", () => {
  const group = (over = {}) => ({
    id: "g1",
    libraryId: "l1",
    folder: "Homer/The Odyssey/",
    title: "The Odyssey",
    itemId: "b1",
    files: 12,
    bytes: 640_000_000,
    uploadedAt: Date.now() - 3 * 86_400_000,
    canDelete: true,
    ...over,
  });

  it("lists groups and removes one after a confirm", async () => {
    a.uploaded.mockResolvedValue({
      groups: [group(), group({ id: "g2", folder: "Keep/", files: 1, canDelete: false })],
      total: 2,
    });
    a.deleteUploadedGroup.mockResolvedValue({ deleted: 12, failed: [], freedBytes: 640_000_000 });
    render(Upload);
    expect(await screen.findByText("Homer / The Odyssey")).toBeInTheDocument();
    expect(screen.getByText("12 files · 640 MB · 3 d ago")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove Keep" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Remove Homer / The Odyssey" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("This deletes the files from storage and frees 640 MB.");
    expect(dialog).toHaveTextContent(
      "Listening progress stays, and playlist entries show as unavailable.",
    );
    expect(a.deleteUploadedGroup).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(a.deleteUploadedGroup).toHaveBeenCalledWith("g1"));
    await waitFor(() => expect(screen.queryByText("Homer / The Odyssey")).toBeNull());
    expect(toast.items.some((t) => t.text === "Removed. Freed 640 MB.")).toBe(true);
    expect(session.refreshMe).toHaveBeenCalled();
  });

  it("shows who uploaded to library admins", async () => {
    a.uploaded.mockResolvedValue({
      groups: [group({ uploader: { id: "u2", name: "ben" } })],
      total: 1,
    });
    render(Upload);
    expect(await screen.findByText(/by ben/)).toBeInTheDocument();
  });

  it("keeps the confirm open and explains a failed removal", async () => {
    a.uploaded.mockResolvedValue({ groups: [group()], total: 1 });
    a.deleteUploadedGroup.mockRejectedValue(
      new ApiError({ kind: "http", status: 409, code: "storage_read_only" }),
    );
    render(Upload);
    await fireEvent.click(await screen.findByRole("button", { name: /^Remove Homer/ }));
    const dialog = await screen.findByRole("dialog");
    await fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("read-only");
  });
});

describe("New library", () => {
  const withCreate = () =>
    setMe({ uploads: info({ canCreateLibraries: true, createUnavailableReason: null }) });

  it("opens from the select, maps errors, and selects the new library", async () => {
    withCreate();
    render(Upload);
    const select = (await screen.findByLabelText("Upload to library")) as HTMLSelectElement;
    expect([...select.options].at(-1)?.text).toBe("New library…");
    await fireEvent.change(select, { target: { value: "__new" } });
    const dialog = await screen.findByRole("dialog");
    const name = within(dialog).getByLabelText("Name");
    expect(name).toHaveFocus();
    const books = within(dialog).getByRole("button", { name: "Audiobooks" });
    const music = within(dialog).getByRole("button", { name: "Music" });
    expect(books).toHaveAttribute("aria-pressed", "true");
    await fireEvent.click(music);
    expect(music).toHaveAttribute("aria-pressed", "true");
    expect(books).toHaveAttribute("aria-pressed", "false");

    a.createUserLibrary.mockRejectedValueOnce(
      new ApiError({ kind: "http", status: 409, code: "name_taken" }),
    );
    await fireEvent.input(name, { target: { value: "Jazz" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "A library with that name already exists.",
    );
    a.createUserLibrary.mockRejectedValueOnce(
      new ApiError({ kind: "http", status: 409, code: "library_limit" }),
    );
    await fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() =>
      expect(within(dialog).getByRole("alert")).toHaveTextContent("number of libraries"),
    );
    a.createUserLibrary.mockRejectedValueOnce(
      new ApiError({ kind: "http", status: 409, code: "storage_read_only" }),
    );
    await fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent("read-only"));

    a.createUserLibrary.mockResolvedValueOnce({
      library: lib("l9", "Jazz", "music", { owned: true }),
    });
    (session.refreshMe as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      setMe({
        libraries: [lib("l1", "Classics", "book"), lib("l9", "Jazz", "music", { owned: true })],
        uploads: info({ canCreateLibraries: true, createUnavailableReason: null }),
      });
    });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() =>
      expect(a.createUserLibrary).toHaveBeenLastCalledWith({ name: "Jazz", kind: "music" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((screen.getByLabelText("Upload to library") as HTMLSelectElement).value).toBe("l9");
    expect(session.refreshMe).toHaveBeenCalled();
  });

  it("rejects an empty name without a request", async () => {
    withCreate();
    render(Upload);
    await fireEvent.change(await screen.findByLabelText("Upload to library"), {
      target: { value: "__new" },
    });
    const dialog = await screen.findByRole("dialog");
    await fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("1 to 100 characters");
    expect(a.createUserLibrary).not.toHaveBeenCalled();
  });
});
