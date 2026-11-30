import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";

const token = process.env.SB_E2E_SETUP_TOKEN ?? "";

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s) from a base32 secret, like any authenticator app. */
function totp(base32: string, nowMs = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of base32.replace(/[\s=]/g, "").toUpperCase()) {
    bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  }
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => Number.parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / 30)));
  const h = createHmac("sha1", key).update(counter).digest();
  const off = (h[h.length - 1] ?? 0) & 0xf;
  const bin = h.readUInt32BE(off) & 0x7fffffff;
  return String(bin % 1_000_000).padStart(6, "0");
}

test("setup, sign in, open a book and play it", async ({ page }) => {
  test.skip(!token, "run through e2e/run.mjs (needs a server, MinIO and a setup token)");
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  // First run: / redirects to Setup.
  await page.goto("/");
  await expect(page).toHaveURL(/\/setup$/);
  await page.getByLabel("Setup token").fill(token);
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByLabel("Admin username").fill("admin");
  await page.getByLabel("Password", { exact: true }).fill("correct horse battery staple");
  await page.getByLabel("Confirm password").fill("correct horse battery staple");
  await page.getByRole("button", { name: "Next" }).click();
  // Default SB_REQUIRE_TOTP=admins: the new admin's session is restricted, so Setup goes straight to
  // Enrol (library creation would be refused with mfa_setup_required).
  await expect(page).toHaveURL(/\/enrol$/);
  await page.getByLabel("Current password").fill("correct horse battery staple");
  await page.getByRole("button", { name: "Continue" }).click();
  const secret = ((await page.locator(".keytext").textContent()) ?? "").replace(/\s/g, "");
  expect(secret).toMatch(/^[A-Z2-7]{16,}$/);
  const code = totp(secret);
  for (let i = 0; i < 6; i++) {
    await page.getByLabel(`Digit ${i + 1} of 6`).fill(code[i] ?? "");
  }
  await expect(page.getByText("I saved these codes")).toBeVisible();
  await page.getByLabel("I saved these codes").check();
  await page.getByRole("button", { name: "Continue" }).click();

  // After enrolment an admin with no libraries lands on the same "Create your first library" step.
  await expect(page).toHaveURL(/\/setup\/library$/);
  await expect(page.getByRole("heading", { name: "Create your first library" })).toBeVisible();
  await page.getByLabel("Library name").fill("Audiobooks");
  await page.getByLabel("Bucket prefix").fill("Audiobooks/");
  await page.getByRole("button", { name: "Create library" }).click();

  // Wait for the first scan to produce the book.
  await expect(async () => {
    await page.goto("/books");
    await expect(page.getByRole("link", { name: /Pride and Prejudice/ }).first()).toBeVisible({
      timeout: 2000,
    });
  }).toPass({ timeout: 60_000, intervals: [2000] });

  await page
    .getByRole("link", { name: /Pride and Prejudice/ })
    .first()
    .click();
  await expect(page.getByRole("heading", { name: "Pride and Prejudice" })).toBeVisible();
  await page.getByRole("button", { name: /^(Play|Resume)$/ }).click();

  const dialog = page.getByRole("dialog", { name: "Now playing" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Pause" })).toBeVisible({ timeout: 15_000 });
  // The audio element is not in the DOM; the scrubber follows its position.
  const slider = dialog.getByRole("slider");
  await expect
    .poll(async () => Number(await slider.inputValue()), { timeout: 15_000 })
    .toBeGreaterThan(0);
  expect(errors).toEqual([]);
});
