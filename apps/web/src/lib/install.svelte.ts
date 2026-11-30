/**
 * Keeps the browser's install prompt (Chrome, Edge, Samsung Internet) so the Install page can
 * offer a button. The event fires once, early, and is gone if nobody catches it, so the layout
 * starts this store app-wide.
 */

export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

class InstallPrompt {
  /** The saved prompt, or null when the browser has not offered one (or it was used or installed). */
  deferred = $state<BeforeInstallPromptEvent | null>(null);

  /** Listen for the install events. Returns a function that stops listening. */
  start(win: Window = window): () => void {
    const onPrompt = (e: Event) => {
      // Stop the mini-infobar; the app shows its own button instead.
      e.preventDefault();
      this.deferred = e as BeforeInstallPromptEvent;
    };
    const onInstalled = () => {
      this.deferred = null;
    };
    win.addEventListener("beforeinstallprompt", onPrompt);
    win.addEventListener("appinstalled", onInstalled);
    return () => {
      win.removeEventListener("beforeinstallprompt", onPrompt);
      win.removeEventListener("appinstalled", onInstalled);
    };
  }

  /** Show the browser's install dialog. A saved prompt can only be shown once. */
  async install(): Promise<"accepted" | "dismissed" | "unavailable"> {
    const event = this.deferred;
    if (!event) return "unavailable";
    this.deferred = null;
    await event.prompt();
    const choice = await event.userChoice;
    return choice.outcome;
  }
}

export const installPrompt = new InstallPrompt();
