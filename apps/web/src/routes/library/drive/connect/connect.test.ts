import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  driveStatus: vi.fn(),
  createDriveConnection: vi.fn(),
  driveAuthorize: vi.fn(),
  driveConnection: vi.fn(),
  driveListFolders: vi.fn(),
  driveCheckFolder: vi.fn(),
  createUserLibrary: vi.fn(),
  scanLibrary: vi.fn(),
  search: "",
  goto: vi.fn(),
}));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: {
    driveStatus: h.driveStatus,
    createDriveConnection: h.createDriveConnection,
    driveAuthorize: h.driveAuthorize,
    driveConnection: h.driveConnection,
    driveListFolders: h.driveListFolders,
    driveCheckFolder: h.driveCheckFolder,
    createUserLibrary: h.createUserLibrary,
    scanLibrary: h.scanLibrary,
  },
}));
vi.mock("$app/navigation", () => ({ goto: h.goto }));
vi.mock("$app/state", () => ({
  page: {
    get url() {
      return new URL(`https://sb.test/library/drive/connect${h.search}`);
    },
    params: {},
  },
}));

import Connect from "./+page.svelte";

const REDIRECT = "https://sb.example.ts.net/api/drive/oauth/callback";

function status(over: Record<string, unknown> = {}) {
  return {
    enabled: true,
    canConnect: true,
    modes: ["byo", "service_account"],
    serverApp: null,
    redirectUri: REDIRECT,
    maxLibraries: 3,
    ownedLibraries: 0,
    readOnly: false,
    pickerAvailable: false,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.search = "";
  h.driveStatus.mockResolvedValue(status());
});
afterEach(cleanup);

/** Step 1 is a gate: Continue stays disabled until the real checkbox is ticked. */
async function passDisclosure() {
  const box = await screen.findByRole("checkbox", { name: "I understand" });
  expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  await fireEvent.click(box);
  await fireEvent.click(screen.getByRole("button", { name: "Continue" }));
}

describe("connect wizard", () => {
  it("gates step 1 on the disclosure checkbox and shows the admin-access disclosure", async () => {
    render(Connect);
    await passDisclosure();
    expect(
      await screen.findByRole("heading", { name: "How do you want to connect?" }),
    ).toBeInTheDocument();
  });

  it("shows the admin-access disclosure verbatim on step 1", async () => {
    render(Connect);
    expect(
      await screen.findByText(
        /Server admins can see, scan and play every Drive library on this server/,
      ),
    ).toBeInTheDocument();
  });

  it("offers only the modes the server allows, and Sign in with Google only with the server app", async () => {
    h.driveStatus.mockResolvedValue(status({ modes: ["byo", "service_account"], serverApp: null }));
    render(Connect);
    await passDisclosure();
    expect(
      await screen.findByRole("button", { name: /Use your own Google app/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Share a folder with a service account/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Sign in with Google/ })).toBeNull();
  });

  it("shows Sign in with Google when the server app is configured, with the honest file-scope limit", async () => {
    h.driveStatus.mockResolvedValue(
      status({
        modes: ["byo", "service_account", "server"],
        serverApp: { available: true, scopeLevel: "file" },
      }),
    );
    render(Connect);
    await passDisclosure();
    expect(await screen.findByRole("button", { name: /Sign in with Google/ })).toBeInTheDocument();
    expect(
      screen.getByText(/not visible to SoundBucket unless you choose them/),
    ).toBeInTheDocument();
  });

  it("the A guide shows the In-production warning, the redirect URI with a copy button, and a masked secret", async () => {
    render(Connect);
    await passDisclosure();
    await fireEvent.click(await screen.findByRole("button", { name: /Use your own Google app/ }));
    expect((await screen.findAllByText(/In production/)).length).toBeGreaterThan(0);
    expect(screen.getByText(REDIRECT)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Copy" }).length).toBeGreaterThan(0);
    expect(screen.getByLabelText("Client secret")).toHaveAttribute("type", "password");
  });

  it("the B guide explains the Shared Drive limit", async () => {
    render(Connect);
    await passDisclosure();
    await fireEvent.click(
      await screen.findByRole("button", { name: /Share a folder with a service account/ }),
    );
    expect(
      await screen.findByText(/Uploads only work in a Google Workspace Shared Drive/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Content manager/)).toBeInTheDocument();
  });

  it("keeps the typed credentials local until Connect is pressed", async () => {
    h.createDriveConnection.mockResolvedValue({
      id: "c1",
      mode: "byo",
      label: "",
      scopeLevel: "read",
      status: "pending",
      statusDetail: null,
      accountEmail: null,
      saEmail: null,
      connectedAt: null,
      lastOkAt: null,
      libraries: [],
    });
    h.driveAuthorize.mockResolvedValue({
      authUrl: "https://accounts.google.com/o/oauth2/v2/auth?x=1",
    });
    render(Connect);
    await passDisclosure();
    await fireEvent.click(await screen.findByRole("button", { name: /Use your own Google app/ }));
    const id = await screen.findByLabelText("Client ID");
    const secret = screen.getByLabelText("Client secret") as HTMLInputElement;
    await fireEvent.input(id, { target: { value: "12345-abc.apps.googleusercontent.com" } });
    await fireEvent.input(secret, { target: { value: "GOCSPX-verysecretvalue" } });
    // the Connect button is the form submit; it is not clicked here because it navigates the window
    expect(secret.value).toBe("GOCSPX-verysecretvalue");
    expect(h.createDriveConnection).not.toHaveBeenCalled();
  });

  describe("folder step", () => {
    const connection = (over: Record<string, unknown> = {}) => ({
      id: "c1",
      mode: "server",
      label: "",
      scopeLevel: "write",
      status: "connected",
      statusDetail: null,
      accountEmail: "a@b.c",
      saEmail: null,
      connectedAt: 1,
      lastOkAt: 1,
      libraries: [],
      ...over,
    });
    const serverStatus = (scopeLevel: string, browse = true) =>
      status({
        modes: ["server"],
        serverApp: { available: true, scopeLevel },
        browse,
      });

    beforeEach(() => {
      h.search = "?connection=c1&result=ok";
      h.driveListFolders.mockResolvedValue({
        parent: null,
        entries: [{ id: "folderAAAAAA1", name: "Audiobooks", kind: "folder" }],
        nextPageToken: null,
        sharedDrivesAvailable: true,
      });
      h.driveCheckFolder.mockResolvedValue({
        name: "Audiobooks",
        driveType: "my",
        writable: true,
        writeBlockedReason: null,
      });
      h.createUserLibrary.mockResolvedValue({ library: { id: "l1", name: "Books" } });
      h.scanLibrary.mockResolvedValue({});
    });

    async function pickAndCreate() {
      await fireEvent.click(await screen.findByRole("button", { name: /Audiobooks/ }));
      await fireEvent.click(await screen.findByRole("button", { name: "Use this folder" }));
      await screen.findByText(/in My Drive/);
      await fireEvent.input(screen.getByLabelText("Library name"), { target: { value: "Books" } });
      await fireEvent.click(screen.getByRole("button", { name: "Create library" }));
    }

    it("server app with a broad scope opens the browser and sends the chosen folder", async () => {
      h.driveStatus.mockResolvedValue(serverStatus("write"));
      h.driveConnection.mockResolvedValue(connection());
      render(Connect);
      expect(await screen.findByRole("navigation", { name: "Folder path" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Use this folder" })).toBeDisabled();
      expect(screen.getByText("Open the folder that holds your audio.")).toBeInTheDocument();
      await pickAndCreate();
      expect(h.driveCheckFolder).toHaveBeenCalledWith("c1", "folderAAAAAA1");
      expect(h.createUserLibrary).toHaveBeenCalledWith({
        name: "Books",
        kind: "music",
        source: { type: "gdrive", connectionId: "c1", folder: "folderAAAAAA1" },
      });
    });

    it("offers Sermons for audiobooks only and sends bookLayout sermons", async () => {
      h.driveStatus.mockResolvedValue(serverStatus("write"));
      h.driveConnection.mockResolvedValue(connection());
      render(Connect);
      await fireEvent.click(await screen.findByRole("button", { name: /Audiobooks/ }));
      await fireEvent.click(await screen.findByRole("button", { name: "Use this folder" }));
      await screen.findByText(/in My Drive/);
      expect(screen.queryByLabelText("Sermons")).toBeNull();
      await fireEvent.click(screen.getByLabelText("Audiobooks"));
      expect(
        screen.getByText("Each file is its own book. Top folders are preachers."),
      ).toBeInTheDocument();
      await fireEvent.click(screen.getByLabelText("Sermons"));
      await fireEvent.input(screen.getByLabelText("Library name"), {
        target: { value: "Messages" },
      });
      await fireEvent.click(screen.getByRole("button", { name: "Create library" }));
      await vi.waitFor(() =>
        expect(h.createUserLibrary).toHaveBeenCalledWith({
          name: "Messages",
          kind: "book",
          bookLayout: "sermons",
          source: { type: "gdrive", connectionId: "c1", folder: "folderAAAAAA1" },
        }),
      );
    });

    it("server app at file scope sends no folder and shows no browser", async () => {
      h.driveStatus.mockResolvedValue(serverStatus("file"));
      h.driveConnection.mockResolvedValue(connection({ scopeLevel: "file" }));
      render(Connect);
      await fireEvent.input(await screen.findByLabelText("Library name"), {
        target: { value: "Books" },
      });
      expect(screen.queryByRole("navigation", { name: "Folder path" })).toBeNull();
      await fireEvent.click(screen.getByRole("button", { name: "Create library" }));
      expect(h.driveListFolders).not.toHaveBeenCalled();
      expect(h.createUserLibrary).toHaveBeenCalledWith({
        name: "Books",
        kind: "music",
        source: { type: "gdrive", connectionId: "c1" },
      });
    });

    it("follows the connection's scope, not the server's current one", async () => {
      // Connected at file scope, then the admin widened the server app: still no folder.
      h.driveStatus.mockResolvedValue(serverStatus("write"));
      h.driveConnection.mockResolvedValue(connection({ scopeLevel: "file" }));
      render(Connect);
      await fireEvent.input(await screen.findByLabelText("Library name"), {
        target: { value: "Books" },
      });
      expect(screen.queryByRole("navigation", { name: "Folder path" })).toBeNull();
      await fireEvent.click(screen.getByRole("button", { name: "Create library" }));
      expect(h.driveListFolders).not.toHaveBeenCalled();
      expect(h.createUserLibrary).toHaveBeenCalledWith({
        name: "Books",
        kind: "music",
        source: { type: "gdrive", connectionId: "c1" },
      });
    });

    it("a broad connection gets the browser even if the server app is now file scope", async () => {
      h.driveStatus.mockResolvedValue(serverStatus("file"));
      h.driveConnection.mockResolvedValue(connection({ scopeLevel: "write" }));
      render(Connect);
      expect(await screen.findByRole("navigation", { name: "Folder path" })).toBeInTheDocument();
      await pickAndCreate();
      expect(h.createUserLibrary).toHaveBeenCalledWith({
        name: "Books",
        kind: "music",
        source: { type: "gdrive", connectionId: "c1", folder: "folderAAAAAA1" },
      });
    });

    it("offers Podcasts when the folder check allows them, and creates kind podcast", async () => {
      h.driveStatus.mockResolvedValue(serverStatus("write"));
      h.driveConnection.mockResolvedValue(connection());
      h.driveCheckFolder.mockResolvedValue({
        name: "Audiobooks",
        driveType: "my",
        writable: true,
        writeBlockedReason: null,
        podcastAllowed: true,
      });
      render(Connect);
      await fireEvent.click(await screen.findByRole("button", { name: /Audiobooks/ }));
      await fireEvent.click(await screen.findByRole("button", { name: "Use this folder" }));
      await fireEvent.click(await screen.findByRole("radio", { name: "Podcasts" }));
      expect(
        screen.getByText(
          "New episodes you choose to keep are saved into this folder in your Google Drive.",
        ),
      ).toBeInTheDocument();
      await fireEvent.input(screen.getByLabelText("Library name"), { target: { value: "Shows" } });
      await fireEvent.click(screen.getByRole("button", { name: "Create library" }));
      expect(h.createUserLibrary).toHaveBeenCalledWith({
        name: "Shows",
        kind: "podcast",
        source: { type: "gdrive", connectionId: "c1", folder: "folderAAAAAA1" },
      });
    });

    it("disables Podcasts with the reason when the folder is not writable", async () => {
      h.driveStatus.mockResolvedValue(serverStatus("write"));
      h.driveConnection.mockResolvedValue(connection());
      h.driveCheckFolder.mockResolvedValue({
        name: "Audiobooks",
        driveType: "my",
        writable: false,
        writeBlockedReason: "folder_read_only",
        podcastAllowed: false,
      });
      render(Connect);
      await fireEvent.click(await screen.findByRole("button", { name: /Audiobooks/ }));
      await fireEvent.click(await screen.findByRole("button", { name: "Use this folder" }));
      const radio = await screen.findByRole("radio", { name: "Podcasts" });
      expect(radio).toBeDisabled();
      expect(screen.getByText(/needs permission to add files there/)).toBeInTheDocument();
    });

    it("does not offer Podcasts when an older server omits podcastAllowed", async () => {
      h.driveStatus.mockResolvedValue(serverStatus("write"));
      h.driveConnection.mockResolvedValue(connection());
      render(Connect);
      await fireEvent.click(await screen.findByRole("button", { name: /Audiobooks/ }));
      await fireEvent.click(await screen.findByRole("button", { name: "Use this folder" }));
      await screen.findByRole("radio", { name: "Music" });
      expect(screen.queryByRole("radio", { name: "Podcasts" })).toBeNull();
    });

    it("falls back to the folder link field when the server has no browser", async () => {
      h.driveStatus.mockResolvedValue(serverStatus("write", false));
      h.driveConnection.mockResolvedValue(connection());
      render(Connect);
      expect(await screen.findByLabelText("Folder link")).toBeInTheDocument();
      expect(screen.queryByRole("navigation", { name: "Folder path" })).toBeNull();
      expect(h.driveListFolders).not.toHaveBeenCalled();
    });

    it("lets the person switch to pasting a link", async () => {
      h.driveStatus.mockResolvedValue(serverStatus("write"));
      h.driveConnection.mockResolvedValue(connection());
      render(Connect);
      await fireEvent.click(
        await screen.findByRole("button", { name: "Paste a folder link instead" }),
      );
      expect(screen.getByLabelText("Folder link")).toBeInTheDocument();
    });
  });
});
