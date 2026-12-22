import { toast } from "../ui/toast.svelte";

/** Copy text and say so. Without clipboard permission the toast says what to do instead. */
export async function copyLink(url: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(url);
    toast.show("Link copied");
  } catch {
    toast.show("Couldn't copy. Open the link from the sheet instead.");
  }
}
