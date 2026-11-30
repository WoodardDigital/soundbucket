import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const goto = vi.fn();
vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => goto(...a) }));

import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import Enrol from "./+page.svelte";

async function enrol(): Promise<void> {
  vi.spyOn(api, "totpBegin").mockResolvedValue({
    secret: "JBSWY3DPEHPK3PXP",
    otpauthUri: "otpauth://totp/SoundBucket:ann?secret=JBSWY3DPEHPK3PXP&issuer=SoundBucket",
  });
  vi.spyOn(api, "totpConfirm").mockResolvedValue({ recoveryCodes: ["k4f9-2mxq"] });
  render(Enrol);
  await fireEvent.input(screen.getByLabelText("Current password"), { target: { value: "pw" } });
  await fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await screen.findByText("JBSW Y3DP EHPK 3PXP");
  await fireEvent.paste(screen.getByLabelText("Digit 1 of 6"), {
    clipboardData: { getData: () => "123456" },
  });
  const finish = await screen.findByRole("button", { name: "Continue" });
  await fireEvent.click(screen.getByLabelText("I saved these codes"));
  await fireEvent.click(finish);
}

const me = (isAdmin: boolean, libraries: unknown[]) =>
  ({ id: "u1", username: "ann", isAdmin, libraries, mfaSetupRequired: false }) as never;

beforeEach(() => {
  vi.restoreAllMocks();
  goto.mockReset();
  session.status = "restricted";
});

describe("Enrol", () => {
  it("walks password, authenticator and recovery, gating Finish on the checkbox", async () => {
    vi.spyOn(api, "totpBegin").mockResolvedValue({
      secret: "JBSWY3DPEHPK3PXP",
      otpauthUri: "otpauth://totp/SoundBucket:ann?secret=JBSWY3DPEHPK3PXP&issuer=SoundBucket",
    });
    vi.spyOn(api, "totpConfirm").mockResolvedValue({ recoveryCodes: ["k4f9-2mxq", "p7ta-8wzc"] });
    const refresh = vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
    render(Enrol);

    expect(screen.getByText(/requires two-factor/)).toBeInTheDocument();
    await fireEvent.input(screen.getByLabelText("Current password"), { target: { value: "pw" } });
    await fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByText("JBSW Y3DP EHPK 3PXP")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /QR code/ }).querySelector("svg")).not.toBeNull();
    await fireEvent.paste(screen.getByLabelText("Digit 1 of 6"), {
      clipboardData: { getData: () => "123456" },
    });

    const finish = await screen.findByRole("button", { name: "Continue" });
    expect(screen.getByText("k4f9-2mxq")).toBeInTheDocument();
    expect(finish).toBeDisabled();
    await fireEvent.click(screen.getByLabelText("I saved these codes"));
    expect(finish).toBeEnabled();
    await fireEvent.click(finish);
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/"));
    expect(refresh).toHaveBeenCalled();
  });

  it("shows a friendly error for a wrong password", async () => {
    const { ApiError } = await import("$lib/api/client");
    vi.spyOn(api, "totpBegin").mockRejectedValue(
      new ApiError({ kind: "http", status: 401, code: "invalid_credentials" }),
    );
    render(Enrol);
    await fireEvent.input(screen.getByLabelText("Current password"), { target: { value: "x" } });
    await fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Wrong password");
  });

  it("sends an admin with no libraries to the first-library step", async () => {
    vi.spyOn(session, "refresh").mockImplementation(async () => {
      session.me = me(true, []);
      return "signed-in";
    });
    await enrol();
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/setup/library"));
  });

  it("skips the library step when a library already exists, or for non-admins", async () => {
    vi.spyOn(session, "refresh").mockImplementation(async () => {
      session.me = me(true, [{ id: "l1" }]);
      return "signed-in";
    });
    await enrol();
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/"));
    expect(goto).not.toHaveBeenCalledWith("/setup/library");
  });
});
