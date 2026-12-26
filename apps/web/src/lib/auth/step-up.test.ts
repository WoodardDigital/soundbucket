import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "$lib/api/client";
import { passkeyApi } from "$lib/api/passkeys";
import {
  ASSERTION_JSON,
  domError,
  installWebAuthn,
  mePasskeys,
  REQUEST_OPTIONS,
  uninstallWebAuthn,
} from "./passkey-fakes";
import StepUpDialog from "./StepUpDialog.svelte";
import { session } from "./session.svelte";
import { isStepUpCancelled, proofFields, stepUp, withStepUp } from "./step-up.svelte";

afterEach(() => {
  cleanup();
  uninstallWebAuthn();
  vi.restoreAllMocks();
  session.me = null;
});

const required = (factors: string[]) => {
  const e = new ApiError({ kind: "http", status: 403, code: "step_up_required" });
  e.factors = factors;
  return e;
};
const failed = (factors: string[]) => {
  const e = new ApiError({ kind: "http", status: 403, code: "step_up_failed" });
  e.factors = factors;
  return e;
};

async function fillPassword(v: string) {
  await fireEvent.input(await screen.findByLabelText("Your password"), { target: { value: v } });
}
const confirm = () => fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

describe("proofFields", () => {
  it("maps no proof to nothing and a password proof to the request fields", () => {
    expect(proofFields(null)).toEqual({});
    expect(proofFields({ kind: "password", password: "pw" })).toEqual({ currentPassword: "pw" });
    expect(proofFields({ kind: "password", password: "pw", totpCode: "123456" })).toEqual({
      currentPassword: "pw",
      totpCode: "123456",
    });
    const passkey = { ceremony: "c1", response: ASSERTION_JSON } as never;
    expect(proofFields({ kind: "passkey", passkey })).toEqual({ passkey });
  });
});

describe("withStepUp", () => {
  it("passes through when no step-up is needed", async () => {
    const call = vi.fn().mockResolvedValue("done");
    render(StepUpDialog);
    await expect(withStepUp(call)).resolves.toBe("done");
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith(null);
    expect(stepUp.open).toBe(false);
  });

  it("does not catch other errors", async () => {
    const err = new ApiError({ kind: "http", status: 403, code: "forbidden" });
    await expect(withStepUp(vi.fn().mockRejectedValue(err))).rejects.toBe(err);
    expect(stepUp.open).toBe(false);
  });

  it("required -> prompt for the password -> retry -> success", async () => {
    const call = vi
      .fn()
      .mockRejectedValueOnce(required(["password"]))
      .mockResolvedValueOnce(7);
    render(StepUpDialog);
    const p = withStepUp(call);
    await fillPassword("hunter2hunter2");
    expect(screen.queryByLabelText("Authenticator code")).toBeNull();
    await confirm();
    await expect(p).resolves.toBe(7);
    expect(call).toHaveBeenLastCalledWith({ kind: "password", password: "hunter2hunter2" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("asks for the code too when the server lists totp, and sends both", async () => {
    const call = vi
      .fn()
      .mockRejectedValueOnce(required(["password", "totp"]))
      .mockResolvedValueOnce("ok");
    render(StepUpDialog);
    const p = withStepUp(call);
    await fillPassword("pw");
    await fireEvent.input(screen.getByLabelText("Authenticator code"), {
      target: { value: "123 456" },
    });
    await confirm();
    await expect(p).resolves.toBe("ok");
    expect(call).toHaveBeenLastCalledWith({ kind: "password", password: "pw", totpCode: "123456" });
  });

  it("shows 'Wrong password or code', keeps the dialog open and lets them try again", async () => {
    const call = vi
      .fn()
      .mockRejectedValueOnce(required(["password", "totp"]))
      .mockRejectedValueOnce(failed(["password", "totp"]))
      .mockResolvedValueOnce("ok");
    render(StepUpDialog);
    const p = withStepUp(call);
    await fillPassword("bad");
    await fireEvent.input(screen.getByLabelText("Authenticator code"), {
      target: { value: "000000" },
    });
    await confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent("Wrong password or code");
    // the code field was emptied; the dialog is still there
    expect(screen.getByLabelText("Authenticator code")).toHaveValue("");
    await fillPassword("good");
    await fireEvent.input(screen.getByLabelText("Authenticator code"), {
      target: { value: "111111" },
    });
    await confirm();
    await expect(p).resolves.toBe("ok");
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("cancel throws StepUpCancelled and never repeats the call", async () => {
    const call = vi.fn().mockRejectedValue(required(["password"]));
    render(StepUpDialog);
    const p = withStepUp(call);
    await fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    const err = await p.catch((e) => e);
    expect(isStepUpCancelled(err)).toBe(true);
    expect(call).toHaveBeenCalledTimes(1);
    expect(stepUp.open).toBe(false);
  });

  it("Escape cancels too, and the fields are empty the next time", async () => {
    const call = vi.fn().mockRejectedValue(required(["password"]));
    render(StepUpDialog);
    const p = withStepUp(call);
    await fillPassword("secret");
    await fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(isStepUpCancelled(await p.catch((e) => e))).toBe(true);
    const q = withStepUp(call);
    expect(await screen.findByLabelText("Your password")).toHaveValue("");
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await q.catch(() => undefined);
  });

  it("closes the dialog and rethrows any other failure", async () => {
    const boom = new ApiError({ kind: "http", status: 403, code: "self_target_refused" });
    const call = vi
      .fn()
      .mockRejectedValueOnce(required(["password"]))
      .mockRejectedValueOnce(boom);
    render(StepUpDialog);
    const p = withStepUp(call);
    await fillPassword("pw");
    await confirm();
    await expect(p).rejects.toBe(boom);
    expect(stepUp.open).toBe(false);
  });

  it("falls back to the password when the server names no factors", async () => {
    const call = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ kind: "http", status: 403, code: "step_up_required" }))
      .mockResolvedValueOnce(1);
    render(StepUpDialog);
    const p = withStepUp(call);
    await fillPassword("pw");
    expect(screen.queryByLabelText("Authenticator code")).toBeNull();
    await confirm();
    await expect(p).resolves.toBe(1);
  });
});

describe("withStepUp with a passkey", () => {
  const USE = "Use a passkey instead";
  let n = 0;
  function withPasskeys(count = 1) {
    installWebAuthn();
    session.me = { id: "u1", passkeys: mePasskeys({ count }) } as never;
    n = 0;
    return vi
      .spyOn(passkeyApi, "stepUpOptions")
      .mockImplementation(async () => ({ ceremony: `s${++n}`, publicKey: REQUEST_OPTIONS }));
  }

  it("offers the passkey when the server lists it, and sends only the passkey", async () => {
    withPasskeys();
    const call = vi
      .fn()
      .mockRejectedValueOnce(required(["password", "totp", "passkey"]))
      .mockResolvedValueOnce("ok");
    render(StepUpDialog);
    const p = withStepUp(call);
    await fireEvent.click(await screen.findByRole("button", { name: USE }));
    await expect(p).resolves.toBe("ok");
    const proof = call.mock.calls[1][0];
    expect(proof).toEqual({
      kind: "passkey",
      passkey: { ceremony: "s1", response: ASSERTION_JSON },
    });
    expect(proofFields(proof)).toEqual({ passkey: { ceremony: "s1", response: ASSERTION_JSON } });
  });

  it("does not offer it when the server does not list it, or this browser cannot", async () => {
    withPasskeys();
    const call = vi.fn().mockRejectedValue(required(["password"]));
    render(StepUpDialog);
    const p = withStepUp(call);
    await screen.findByLabelText("Your password");
    expect(screen.queryByRole("button", { name: USE })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await p.catch(() => undefined);

    uninstallWebAuthn();
    const q = withStepUp(vi.fn().mockRejectedValue(required(["password", "passkey"])));
    await screen.findByLabelText("Your password");
    expect(screen.queryByRole("button", { name: USE })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await q.catch(() => undefined);
  });

  it("a failed passkey keeps the dialog open; the next try uses a new ceremony", async () => {
    const opts = withPasskeys();
    const call = vi
      .fn()
      .mockRejectedValueOnce(required(["password", "passkey"]))
      .mockRejectedValueOnce(new ApiError({ kind: "http", status: 403, code: "invalid_passkey" }))
      .mockResolvedValueOnce("ok");
    render(StepUpDialog);
    const p = withStepUp(call);
    await fireEvent.click(await screen.findByRole("button", { name: USE }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That passkey didn't work. Try again.",
    );
    const again = screen.getByRole("button", { name: USE });
    await waitFor(() => expect(again).toBeEnabled());
    await fireEvent.click(again);
    await expect(p).resolves.toBe("ok");
    expect(call.mock.calls[2][0].passkey.ceremony).not.toBe(call.mock.calls[1][0].passkey.ceremony);
    expect(opts.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("cancelling the browser prompt leaves the dialog as it was, with no error", async () => {
    withPasskeys();
    const get = navigator.credentials.get as ReturnType<typeof vi.fn>;
    get.mockRejectedValueOnce(domError("NotAllowedError"));
    const call = vi.fn().mockRejectedValueOnce(required(["password", "passkey"]));
    render(StepUpDialog);
    const p = withStepUp(call);
    await fireEvent.click(await screen.findByRole("button", { name: USE }));
    await waitFor(() => expect(screen.getByRole("button", { name: USE })).toBeEnabled());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(call).toHaveBeenCalledTimes(1);
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(isStepUpCancelled(await p.catch((e) => e))).toBe(true);
  });
});
