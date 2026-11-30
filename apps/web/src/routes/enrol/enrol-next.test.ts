import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const goto = vi.fn();
vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => goto(...a) }));

import { api } from "$lib/api/client";
import { nav } from "$lib/auth/next";
import { session } from "$lib/auth/session.svelte";
import Enrol from "./+page.svelte";

const NEXT = "/oauth/authorize?client_id=c1&state=s";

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

let hard: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.restoreAllMocks();
  goto.mockReset();
  hard = vi.spyOn(nav, "hard").mockImplementation(() => {});
  session.status = "restricted";
  vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
});
afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

describe("Enrol with next", () => {
  it("carries on to the authorize request when enrolment ends", async () => {
    history.replaceState(null, "", `/enrol?next=${encodeURIComponent(NEXT)}`);
    await enrol();
    await waitFor(() => expect(hard).toHaveBeenCalledWith(NEXT));
    expect(goto).not.toHaveBeenCalled();
  });

  it("ignores an unsafe next", async () => {
    history.replaceState(null, "", `/enrol?next=${encodeURIComponent("https://evil.example/")}`);
    await enrol();
    await waitFor(() => expect(goto).toHaveBeenCalled());
    expect(hard).not.toHaveBeenCalled();
  });
});
