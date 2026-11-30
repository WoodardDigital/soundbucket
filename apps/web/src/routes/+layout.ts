import { redirect } from "@sveltejs/kit";
import { api } from "$lib/api/client";
import { guardRedirect } from "$lib/auth/guards";
import { session } from "$lib/auth/session.svelte";

export const ssr = false;
export const prerender = false;

let booted = false;

export const load = async ({ url }: { url: URL }) => {
  if (!booted) {
    booted = true;
    await session.refresh();
  }
  let setupRequired: boolean | null = null;
  if (session.status === "signed-out" && url.pathname !== "/login/totp") {
    try {
      setupRequired = (await api.setupStatus()).setupRequired;
    } catch {
      setupRequired = null;
    }
  }
  const to = guardRedirect(url.pathname, session.status, setupRequired);
  if (to && to !== url.pathname) redirect(307, to);
  return {};
};
