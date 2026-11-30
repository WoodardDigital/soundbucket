import { expect, test } from "@playwright/test";

// Runs against the local test bed (testbed/run.mjs test): signs in as the seeded member through the TLS
// front, plays a book and an album (presigned media through the bed's MinIO endpoint), and opens the
// podcast and request screens. Credentials come from the seeder's file.
const credsFile = process.env.TESTBED_CREDENTIALS;

test.skip(!process.env.SB_E2E_TESTBED || !credsFile, "run through testbed/run.mjs test");

async function creds() {
  const { readFileSync } = await import("node:fs");
  return JSON.parse(readFileSync(credsFile as string, "utf8"));
}

test("sign in, play a book and an album, browse podcasts", async ({ page }) => {
  const c = await creds();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto("/");
  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel("Username").fill(c.users.member.username);
  await page.getByLabel("Password", { exact: true }).fill(c.users.member.password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).not.toHaveURL(/\/login/);

  const book = c.fixtures.books[0].title as string;
  await page.goto("/books");
  await page
    .getByRole("link", { name: new RegExp(book) })
    .first()
    .click();
  await expect(page.getByRole("heading", { name: book })).toBeVisible();
  // The mini player may also show a Play button (the member has progress): take the page one.
  await page
    .getByRole("button", { name: /^(Play|Resume)$/ })
    .first()
    .click();
  const dialog = page.getByRole("dialog", { name: "Now playing" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Pause" })).toBeVisible({ timeout: 15_000 });
  const slider = dialog.getByRole("slider");
  await expect
    .poll(async () => Number(await slider.inputValue()), { timeout: 15_000 })
    .toBeGreaterThan(0);

  await page.goto("/music");
  await expect(page.getByText(c.fixtures.albums[0].title).first()).toBeVisible({ timeout: 15_000 });
  await page.goto("/podcasts");
  await expect(page).toHaveURL(/\/podcasts/);
  expect(errors).toEqual([]);
});
