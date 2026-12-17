import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/api/client", async (orig) => {
  const real = await orig<typeof import("$lib/api/client")>();
  const fns = [
    "adminUsers",
    "adminLibraries",
    "adminGrants",
    "adminUpdateLibrary",
    "scanLibrary",
    "libraryScans",
    "forceScanLibrary",
    "libraries",
    "createLibrary",
    "adminUploads",
    "adminAbortUpload",
    "adminDeleteLibrary",
    "libraryRemoval",
    "purgeLibrary",
    "libraryPurgeJob",
  ];
  return { ...real, api: Object.fromEntries(fns.map((f) => [f, vi.fn()])) };
});

import { api } from "$lib/api/client";
import LibrariesAdmin from "./LibrariesAdmin.svelte";

const a = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
afterEach(cleanup);

const libs = [
  { id: "l1", name: "Classics", kind: "book", prefix: "books/classics/", owner: null },
  {
    id: "l2",
    name: "Ben's jazz",
    kind: "music",
    prefix: "users/ben/l2/",
    owner: { id: "ben", username: "ben" },
  },
  { id: "l9", name: "Shows", kind: "podcast", prefix: "podcasts/", owner: null },
];
const uploads = (over = {}) => ({
  readOnly: false,
  enabled: true,
  lifecycle: "none",
  uploads: [],
  ...over,
});
const upSession = {
  id: "s1",
  libraryName: "Classics",
  user: { id: "ben", username: "ben" },
  declaredBytes: 640_000_000,
  updatedAt: Date.now() - 5 * 60_000,
  files: [{ id: "f1" }, { id: "f2" }],
};

beforeEach(() => {
  for (const f of Object.values(a)) f.mockReset();
  a.adminUsers.mockResolvedValue({ users: [] });
  a.adminLibraries.mockResolvedValue({ libraries: libs });
  a.adminGrants.mockResolvedValue({ grants: [] });
  a.libraries.mockResolvedValue({
    libraries: [
      { id: "l1", itemCount: 12, lastScan: { at: 1_700_000_000_000, status: "ok" } },
      { id: "l9", itemCount: 4 },
    ],
  });
  a.adminUploads.mockResolvedValue(uploads());
  a.libraryRemoval.mockResolvedValue(removal());
});

const removal = (purge: Record<string, unknown> = {}, state: unknown = null) => ({
  library: { id: "l1", name: "Classics", kind: "book", owned: false },
  purge: {
    available: true,
    reason: null,
    objects: 42,
    bytes: 3 * 1024 * 1024 * 1024,
    skipped: 0,
    uploadsActive: 0,
    ...purge,
  },
  state,
  warnings: [],
});
const job = (state: string, over: Record<string, unknown> = {}) => ({
  purge: {
    jobId: "j1",
    libraryId: "l1",
    libraryName: "Classics",
    state,
    total: { objects: 42, bytes: 3 * 1024 ** 3 },
    deleted: { objects: 10, bytes: 1024 ** 3 },
    remaining: { objects: 32, bytes: 2 * 1024 ** 3 },
    failedObjects: 0,
    error: null,
    ...over,
  },
});

describe("LibrariesAdmin", () => {
  it("lists libraries, creates one, renames and rescans", async () => {
    a.createLibrary.mockResolvedValue({ library: { id: "l3" }, warnings: ["No objects here"] });
    a.adminUpdateLibrary.mockResolvedValue({ library: { ...libs[0], name: "Renamed" } });
    a.scanLibrary.mockResolvedValue({ run: { id: "r" }, alreadyRunning: false });
    render(LibrariesAdmin);
    expect(await screen.findByText("books/classics/")).toBeInTheDocument();
    expect(screen.getByText(/12 items/)).toBeInTheDocument();
    expect(screen.getByText(/Last scan ok/)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Rescan Classics" }));
    expect(await screen.findByText("Scan started")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Rename Classics" }));
    await fireEvent.input(screen.getByLabelText("Library name"), { target: { value: "Renamed" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(a.adminUpdateLibrary).toHaveBeenCalledWith("l1", { name: "Renamed" }),
    );
    await fireEvent.input(screen.getByLabelText("Name"), { target: { value: "Kids" } });
    await fireEvent.input(screen.getByLabelText("Bucket prefix"), { target: { value: "kids/" } });
    await fireEvent.click(screen.getByRole("button", { name: "Create library" }));
    await waitFor(() =>
      expect(a.createLibrary).toHaveBeenCalledWith({ name: "Kids", kind: "book", prefix: "kids/" }),
    );
    expect(await screen.findByText("No objects here")).toBeInTheDocument();
  });

  it("creates a sermons library; existing rows show the type as text with no control to change it", async () => {
    a.createLibrary.mockResolvedValue({ library: { id: "l3" }, warnings: [] });
    render(LibrariesAdmin);
    await screen.findByText("books/classics/");
    // The type is read-only after creation: no per-row Type select, and nothing patches a kind.
    const bookRow = screen.getByText("Classics").closest("li") as HTMLElement;
    expect(within(bookRow).queryByRole("combobox")).toBeNull();
    expect(within(bookRow).getByText("Audiobooks")).toBeInTheDocument();
    expect(a.adminUpdateLibrary).not.toHaveBeenCalled();

    await fireEvent.input(screen.getByLabelText("Name"), { target: { value: "Messages" } });
    await fireEvent.input(screen.getByLabelText("Bucket prefix"), {
      target: { value: "messages/" },
    });
    // Sermons is a library type next to Audiobooks and Music, not a book layout option.
    const form = screen
      .getByRole("button", { name: "Create library" })
      .closest("form") as HTMLElement;
    await fireEvent.change(within(form).getByLabelText(/^Type/), { target: { value: "sermon" } });
    expect(
      within(form).getByText("Each file is its own sermon. Top folders are preachers."),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Create library" }));
    await waitFor(() =>
      expect(a.createLibrary).toHaveBeenCalledWith({
        name: "Messages",
        kind: "sermon",
        prefix: "messages/",
      }),
    );
  });

  it("hides Rescan for podcasts and offers a Podcasts type", async () => {
    render(LibrariesAdmin);
    const podcastRow = (await screen.findByText("Shows")).closest("li") as HTMLElement;
    expect(within(podcastRow).queryByRole("button", { name: /Rescan/ })).toBeNull();
    expect(within(podcastRow).queryByRole("button", { name: /Full rescan/ })).toBeNull();
    expect(within(podcastRow).getByText("Feeds are checked every hour")).toBeInTheDocument();
    expect(within(podcastRow).queryByText(/Last scan|Not scanned yet/)).toBeNull();
    const bookRow = screen.getByText("Classics").closest("li") as HTMLElement;
    expect(within(bookRow).getByRole("button", { name: "Rescan Classics" })).toBeInTheDocument();
    const select = screen.getAllByLabelText(/^Type/).at(-1) as HTMLSelectElement;
    const opt = within(select).getByRole("option", { name: "Podcasts" }) as HTMLOptionElement;
    expect(opt.disabled).toBe(false);
  });

  it("badges user libraries with their owner", async () => {
    render(LibrariesAdmin);
    expect(await screen.findByText("Owned by ben")).toBeInTheDocument();
    expect(screen.getAllByText(/Owned by/)).toHaveLength(1);
  });

  it("shows the owner's private name with their username", async () => {
    a.adminUsers.mockResolvedValue({
      users: [{ id: "ben", username: "ben", adminLabel: "Uncle Ben" }],
    });
    render(LibrariesAdmin);
    expect(await screen.findByText("Owned by Uncle Ben (ben)")).toBeInTheDocument();
  });

  it("shows the read-only banner only when the server says so", async () => {
    render(LibrariesAdmin);
    await screen.findByText("Classics");
    expect(screen.queryByText(/Storage is read-only/)).toBeNull();
    cleanup();
    a.adminUploads.mockResolvedValue(uploads({ readOnly: true }));
    render(LibrariesAdmin);
    expect(
      await screen.findByText("Storage is read-only: uploads and user libraries are off"),
    ).toBeInTheDocument();
  });

  it("full rescan needs a confirm, then sends full=true", async () => {
    a.scanLibrary.mockResolvedValue({ run: { id: "r" }, alreadyRunning: false });
    render(LibrariesAdmin);
    await fireEvent.click(await screen.findByRole("button", { name: "Full rescan Classics" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/re-reads every file/)).toBeInTheDocument();
    expect(
      within(dialog).getByText(/ids, listening progress and downloads are kept/i),
    ).toBeInTheDocument();
    expect(a.scanLibrary).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Start full rescan" }));
    await waitFor(() => expect(a.scanLibrary).toHaveBeenCalledWith("l1", true));
    expect(await screen.findByText("Full rescan started")).toBeInTheDocument();
  });

  it("cancelling the full rescan confirm sends nothing", async () => {
    render(LibrariesAdmin);
    await fireEvent.click(await screen.findByRole("button", { name: "Full rescan Classics" }));
    const dialog = await screen.findByRole("dialog");
    await fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(a.scanLibrary).not.toHaveBeenCalled();
  });

  it("lists uploads in progress and aborts one after a confirm", async () => {
    a.adminUploads
      .mockResolvedValueOnce(uploads({ uploads: [upSession] }))
      .mockResolvedValue(uploads());
    a.adminAbortUpload.mockResolvedValue(undefined);
    render(LibrariesAdmin);
    expect(await screen.findByText("ben → Classics")).toBeInTheDocument();
    expect(screen.getByText(/2 files · 640 MB · last activity 5 min ago/)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Abort upload by ben" }));
    const dialog = await screen.findByRole("dialog");
    expect(a.adminAbortUpload).not.toHaveBeenCalled();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Abort upload" }));
    await waitFor(() => expect(a.adminAbortUpload).toHaveBeenCalledWith("s1"));
    expect(await screen.findByText("No uploads in progress.")).toBeInTheDocument();
  });

  it("shows the warnings the API returns when deleting a user library", async () => {
    const warning = "3 uploaded objects (1 GB) stay in the bucket and still count against ben";
    a.adminDeleteLibrary.mockResolvedValue({ ok: true, warnings: [warning] });
    render(LibrariesAdmin);
    await screen.findByText("Classics");
    await fireEvent.click(screen.getByRole("button", { name: "Delete Ben's jazz" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(/Its files stay in the bucket and still count against ben\./),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(/Files in storage are not deleted/)).toBeNull();
    await fireEvent.input(within(dialog).getByLabelText(/to confirm/), {
      target: { value: "Ben's jazz" },
    });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Delete library" }));
    await waitFor(() => expect(a.adminDeleteLibrary).toHaveBeenCalledWith("l2"));
    expect(await screen.findByText(warning)).toBeInTheDocument();
  });

  it("lets a server admin delete a library they did not create, after typing its name", async () => {
    a.adminDeleteLibrary.mockResolvedValue({ ok: true });
    render(LibrariesAdmin);
    await screen.findByText("Classics");
    await fireEvent.click(screen.getByRole("button", { name: "Delete Classics" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(
        "Removes the library from SoundBucket. Files in storage are not deleted.",
      ),
    ).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Delete library" });
    const input = within(dialog).getByLabelText(/to confirm/);
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.input(input, { target: { value: "classics" } });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.click(confirm);
    expect(a.adminDeleteLibrary).not.toHaveBeenCalled();
    await fireEvent.input(input, { target: { value: "Classics" } });
    expect((confirm as HTMLButtonElement).disabled).toBe(false);
    await fireEvent.click(confirm);
    await waitFor(() => expect(a.adminDeleteLibrary).toHaveBeenCalledWith("l1"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("asks for the name again each time the sheet opens", async () => {
    render(LibrariesAdmin);
    await screen.findByText("Classics");
    await fireEvent.click(screen.getByRole("button", { name: "Delete Classics" }));
    let dialog = await screen.findByRole("dialog");
    await fireEvent.input(within(dialog).getByLabelText(/to confirm/), {
      target: { value: "Classics" },
    });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await fireEvent.click(screen.getByRole("button", { name: "Delete Shows" }));
    dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Delete library" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    expect(a.adminDeleteLibrary).not.toHaveBeenCalled();
  });
});

describe("the delete prompt: remove or delete the files too", () => {
  async function openPrompt(label = "Delete Classics") {
    render(LibrariesAdmin);
    await screen.findByText("Classics");
    await fireEvent.click(screen.getByRole("button", { name: label }));
    return await screen.findByRole("dialog");
  }
  const radio = (d: HTMLElement, name: RegExp) =>
    within(d).getByRole("radio", { name }) as HTMLInputElement;

  it("offers both choices, with 'Remove from SoundBucket' selected first", async () => {
    const d = await openPrompt();
    expect(radio(d, /Remove from SoundBucket/).checked).toBe(true);
    expect(radio(d, /Delete files too/).disabled).toBe(false);
    expect(within(d).queryByLabelText(/I understand/)).toBeNull();
  });

  it("shows what a purge deletes and needs the name and the tick before it can go", async () => {
    a.purgeLibrary.mockResolvedValue(job("running", { deleted: { objects: 0, bytes: 0 } }));
    a.libraryPurgeJob.mockResolvedValue(job("done"));
    const d = await openPrompt();
    await waitFor(() => expect(radio(d, /Delete files too/).disabled).toBe(false));
    expect(within(d).getByText(/Permanently deletes 42 files \(3\.2 GB\)/)).toBeInTheDocument();
    await fireEvent.click(radio(d, /Delete files too/));
    const go = within(d).getByRole("button", { name: "Delete library and files" });
    expect((go as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.input(within(d).getByLabelText(/to confirm/), {
      target: { value: "Classics" },
    });
    expect((go as HTMLButtonElement).disabled).toBe(true); // still needs the tick
    await fireEvent.click(go);
    expect(a.purgeLibrary).not.toHaveBeenCalled();
    await fireEvent.click(
      within(d).getByLabelText("I understand the files will be permanently deleted from storage"),
    );
    expect((go as HTMLButtonElement).disabled).toBe(false);
    await fireEvent.click(go);
    await waitFor(() => expect(a.purgeLibrary).toHaveBeenCalledWith("l1"));
    await waitFor(() => expect(a.libraryPurgeJob).toHaveBeenCalledWith("j1"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(a.adminDeleteLibrary).not.toHaveBeenCalled();
  });

  it("shows progress while the purge runs", async () => {
    a.purgeLibrary.mockResolvedValue(job("running"));
    a.libraryPurgeJob.mockResolvedValueOnce(job("running")).mockResolvedValue(job("done"));
    const d = await openPrompt();
    await waitFor(() => expect(radio(d, /Delete files too/).disabled).toBe(false));
    await fireEvent.click(radio(d, /Delete files too/));
    await fireEvent.input(within(d).getByLabelText(/to confirm/), {
      target: { value: "Classics" },
    });
    await fireEvent.click(within(d).getByLabelText(/I understand/));
    await fireEvent.click(within(d).getByRole("button", { name: "Delete library and files" }));
    expect(await within(d).findByText(/Deleting files: 10 of 42/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
  });

  it("disables the purge choice with the reason when storage is read-only", async () => {
    a.libraryRemoval.mockResolvedValue(
      removal({ available: false, reason: "read_only", objects: 0, bytes: 0 }),
    );
    const d = await openPrompt();
    await waitFor(() => expect(radio(d, /Delete files too/).disabled).toBe(true));
    expect(within(d).getByText("Storage is read-only")).toBeInTheDocument();
    expect(within(d).queryByLabelText(/I understand/)).toBeNull();
    // Removing from SoundBucket still works.
    a.adminDeleteLibrary.mockResolvedValue({ ok: true });
    await fireEvent.input(within(d).getByLabelText(/to confirm/), {
      target: { value: "Classics" },
    });
    await fireEvent.click(within(d).getByRole("button", { name: "Delete library" }));
    await waitFor(() => expect(a.adminDeleteLibrary).toHaveBeenCalledWith("l1"));
    expect(a.purgeLibrary).not.toHaveBeenCalled();
  });

  it("disables the purge choice when the library's location isn't writable", async () => {
    a.libraryRemoval.mockResolvedValue(removal({ available: false, reason: "not_writable" }));
    const d = await openPrompt();
    await waitFor(() => expect(radio(d, /Delete files too/).disabled).toBe(true));
    expect(within(d).getByText("This library's location isn't writable")).toBeInTheDocument();
  });

  it("fails closed when it can't tell whether storage is writable", async () => {
    a.libraryRemoval.mockRejectedValue(new Error("offline"));
    const d = await openPrompt();
    await waitFor(() =>
      expect(within(d).getByText("Couldn't check whether storage is writable")).toBeInTheDocument(),
    );
    expect(radio(d, /Delete files too/).disabled).toBe(true);
  });

  it("keeps the library and offers a retry when some files could not be deleted", async () => {
    a.purgeLibrary.mockResolvedValue(job("running"));
    a.libraryPurgeJob.mockResolvedValue(
      job("purge_failed", {
        deleted: { objects: 40, bytes: 3 * 1024 ** 3 - 1024 ** 2 },
        remaining: { objects: 2, bytes: 1024 ** 2 },
        failedObjects: 2,
        error: "storage_error",
      }),
    );
    const d = await openPrompt();
    await waitFor(() => expect(radio(d, /Delete files too/).disabled).toBe(false));
    await fireEvent.click(radio(d, /Delete files too/));
    await fireEvent.input(within(d).getByLabelText(/to confirm/), {
      target: { value: "Classics" },
    });
    await fireEvent.click(within(d).getByLabelText(/I understand/));
    await fireEvent.click(within(d).getByRole("button", { name: "Delete library and files" }));
    expect(await within(d).findByText(/2 files \(1 MB\) are still in storage/)).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await fireEvent.click(within(d).getByRole("button", { name: "Retry deleting files" }));
    await waitFor(() => expect(a.purgeLibrary).toHaveBeenCalledTimes(2));
  });

  it("tells the admin when an earlier purge left files behind", async () => {
    a.libraryRemoval.mockResolvedValue(
      removal(
        {},
        {
          state: "purge_failed",
          jobId: "j0",
          total: { objects: 42, bytes: 100 },
          deleted: { objects: 40, bytes: 90 },
          remaining: { objects: 2, bytes: 10 },
          failedObjects: 2,
          error: "storage_error",
        },
      ),
    );
    const d = await openPrompt();
    expect(
      await within(d).findByText(/An earlier attempt didn't finish: 2 files are still in storage/),
    ).toBeInTheDocument();
    await waitFor(() => expect(radio(d, /Delete files too/).disabled).toBe(false));
    await fireEvent.click(radio(d, /Delete files too/));
    expect(within(d).getByRole("button", { name: "Retry deleting files" })).toBeInTheDocument();
  });

  it("disables purge while uploads into the library are still running", async () => {
    a.libraryRemoval.mockResolvedValue(removal({ uploadsActive: 1 }));
    const d = await openPrompt();
    await waitFor(() => expect(radio(d, /Delete files too/).disabled).toBe(true));
    expect(within(d).getByText(/Finish or cancel the uploads/)).toBeInTheDocument();
  });

  it("uses the owner wording for a user's library, and the same two choices", async () => {
    const d = await openPrompt("Delete Ben's jazz");
    expect(
      within(d).getByText(/Its files stay in the bucket and still count against ben\./),
    ).toBeInTheDocument();
    expect(radio(d, /Delete files too/)).toBeInTheDocument();
  });
});
